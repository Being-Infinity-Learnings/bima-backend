// Purpose: Single BullMQ worker for the merged "quiz-runtime" queue,
// handling both kinds of job:
//   - "start-quiz": initializes the runtime + starts the engine when a
//     scheduled quiz's (scheduledStartTime - lobby time) arrives.
//   - phase-action jobs (enterQuestion / finishQuestion / enterLeaderboard /
//     enterResults / complete): advance an already-running quiz's phase.
//
// Require this module once at process boot (see server.js) to start
// consuming jobs. It's safe to run in the same process as the HTTP/socket
// server, or split into a dedicated worker process/deployment.
//
// Previously this was TWO Workers (one per queue), each running its own
// independent idle-poll loop (BZPOPMIN marker wait + delayed-set check on
// every `drainDelay`, plus a stalled-job scan on every `stalledInterval`)
// forever, regardless of whether any job existed. That idle overhead is
// pure BullMQ bookkeeping — Redis has no "wake me up at timestamp X"
// primitive, so *some* periodic check is unavoidable for delayed jobs,
// but running it twice in parallel was pure waste. Merging into one
// Worker halves it outright, and the tuned intervals below (see
// `drainDelay` / `stalledInterval`) cut the rest further — quiz phase
// timing precision comes from the `delay` set on each job, not from how
// often the idle-check runs, so this doesn't cost any real responsiveness.
//
// `concurrency` is what keeps this safe to merge: a rare/slow "start-quiz"
// job for one quiz will never block a time-sensitive phase job for a
// DIFFERENT quiz, since the worker can process several jobs in parallel.
// Two phase jobs racing on the SAME quiz are still serialized correctly —
// that's handled by store.withLock below, exactly as before.
const { Worker } = require("bullmq");
const redis = require("../../config/redis");

const { awardQuizCoins } = require("../coin-reward/coin-reward.service");
const loader = require("./runtime.loader");
const manager = require("./runtime.manager");
const store = require("./runtime.store");
const phaseActions = new Set([
  "enterQuestion", "finishQuestion", "enterLeaderboard", "enterResults", "complete",
]);

const QUEUE_NAME = "quiz-runtime";

async function handleStartQuiz(quizId) {
  if (!(await manager.exists(quizId))) {
    // loader.load() throws ValidationError if the quiz is no longer
    // SCHEDULED (e.g. it was moved back to DRAFT after this job was
    // enqueued but before it fired) — that's a legitimate "skip", not a
    // job failure worth retrying, so we swallow that specific case.
    let initialState;
    try {
      initialState = await loader.load(quizId);
    } catch (err) {
      console.warn(
        `[quiz-runtime] skipping start for ${quizId}: ${err.message}`,
      );
      return;
    }

    await manager.create(initialState);
  }

  // Runtime exists now — either just created above, or already present from
  // a prior attempt. If start() already completed successfully the phase will
  // be past WAITING; skip to avoid double-starting. If it's still WAITING,
  // start() failed on the prior attempt (the guard above short-circuited it)
  // so we must retry it here, otherwise the quiz is permanently stuck.
  const snapshot = await manager.getRuntimeSnapshot(quizId);
  if (!snapshot || snapshot.phase !== "WAITING") {
    return;
  }

  await manager.start(quizId);
}

async function handlePhaseAction(quizId, action, questionIndex, version) {
  if (!phaseActions.has(action)) {
    throw new Error(`Unknown runtime action: ${action}`);
  }

  // Two phase jobs for the SAME quiz can legitimately both be picked up
  // around the same moment — e.g. the natural timer-expiry job is already
  // active/locked (and thus un-cancelable, see runtime.queue.js) at the
  // exact instant a submission that just completed the "everyone answered"
  // check (see submitAnswer() in runtime.engine.js) schedules an immediate
  // follow-up job. Without a lock here, both would run engine[action]()
  // concurrently against the same load-mutate-save state, which can
  // double-advance the phase or double-apply the finishing bonus. Only
  // phase jobs take this lock (submissions and joins don't), so it orders
  // phase jobs against each other, not against submissions.
  await store.withLock(quizId, token =>
    manager.withEngine(quizId, (engine) => {
      const state = engine.runtime;
      if ((version != null && state.version !== version) ||
          (state.nextAction && state.nextAction !== action)) {
        return;
      }
      // The job was scheduled for a question the quiz has since moved past
      // (e.g. a job that was already active when a newer phase cancelled
      // it). Running it now would act on the wrong question. Jobs queued
      // before questionIndex was added carry none and always run.
      if (
        questionIndex !== undefined &&
        questionIndex !== engine.runtime.currentQuestionIndex
      ) {
        console.warn(
          `[quiz-runtime] skipping stale ${action} for ${quizId} (question ${questionIndex}, now ${engine.runtime.currentQuestionIndex})`,
        );
        return;
      }

      return engine[action]();
    }, token),
  );
}

const runtimeWorker = new Worker(
  QUEUE_NAME,
  async (job) => {
    const { quizId, questionIndex } = job.data;

    if (job.name === "retry-quiz-rewards") {
      const payout = await awardQuizCoins(quizId, job.data.scores, job.data.maxPossibleScore);
      await store.saveDeferredRewards(quizId, job.data.scores, payout);
      return;
    }
    if (job.name === "start-quiz") {
      return handleStartQuiz(quizId);
    }

    return handlePhaseAction(quizId, job.name, questionIndex, job.data.version);
  },
  {
    connection: redis.createBullConnection(),

    // Different quizzes' jobs never need to wait on each other; only same-
    // quiz mutations are serialized (via store.withLock, above).
    concurrency: 10,

    // How long the worker blocks waiting for a new job before re-checking
    // the delayed-job set on its own. Quiz phase timing precision comes
    // from each job's own `delay`, not from this — raising it just cuts
    // idle-check overhead when nothing is scheduled.
    drainDelay: 30,

    // How often it scans for stalled jobs. 30s (BullMQ's default) is
    // overkill for a low-traffic app with fast, idempotent-ish handlers;
    // 2 minutes is still fast enough to recover from a crashed worker
    // well before it'd be noticeable.
    stalledInterval: 120000,
  },
);

// Recover missing, exhausted or stalled jobs even when no client is online.
// Re-check the version under the same lease as ordinary and early jobs.
async function recoverOverdue() {
  const ids = await store.overdueQuizzes();
  const outcomes = await Promise.allSettled(ids.map(async id => {
    const state = await store.loadState(id);
    if (state?.nextAction && state.nextDeadline <= Date.now() - 1500) {
      await handlePhaseAction(id, state.nextAction, state.currentQuestionIndex, state.version);
    }
  }));
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") {
      console.error("[quiz-runtime] phase recovery failed", outcome.reason);
    }
  }
}

let recovering = false;
const watchdog = setInterval(async () => {
  if (recovering) return;
  recovering = true;
  try {
    await recoverOverdue();
  } catch (error) {
    console.error("[quiz-runtime] recovery failed", error);
  } finally {
    recovering = false;
  }
}, 1500);
watchdog.unref();
runtimeWorker.once("closing", () => clearInterval(watchdog));

runtimeWorker.on("failed", (job, err) => {
  console.error(
    `[quiz-runtime] job ${job?.id} (${job?.name}) failed:`,
    err.message,
  );
});

module.exports = {
  runtimeWorker,
};
