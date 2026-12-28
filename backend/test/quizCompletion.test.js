const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const repairEndedQuiz = require("../scripts/repair-ended-quiz");

test("completion retries a failed commit without replaying scoring or advancing other phases", {
  skip: spawnSync("redis-server", ["--version"]).status !== 0 && "requires redis-server",
  timeout: 15000,
}, async t => {
  const { redis, stub } = await require("./viewerFixture")(t);
  const id = randomUUID();
  const phaseEndsAt = new Date(Date.now() - 10000);
  const writes = [];
  const broadcasts = [];
  stub("config/prisma", { quiz: {
    update: async ({ where, data }) => {
      writes.push({ where, data });
      if (writes.length === 1) throw new Error("Temporary database outage");
      if (writes.length > 2) throw Object.assign(new Error("Already completed"), { code: "P2025" });
    },
    findUnique: async () => ({ status: "COMPLETED", completedAt: phaseEndsAt }),
  } });
  stub("modules/coin-reward/coin-reward.service", {});
  stub("modules/socket/socket.broadcast", {
    broadcastRuntimeState: (_, state) => broadcasts.push(state.phase),
  });
  const { runtimeQueue, schedulePhaseAction } = require("../src/modules/runtime/runtime.queue");
  const manager = require("../src/modules/runtime/runtime.manager");
  const store = require("../src/modules/runtime/runtime.store");
  const state = {
    quiz: { id, title: "Retry" }, phase: "RESULTS", phaseEndsAt, currentQuestionIndex: 0,
    questions: [{}], viewerBoard: [{ userId: "one", rank: 1, totalScore: 100 }],
  };
  await manager.create({ ...state, phase: "QUESTION" });
  await manager.withEngine(id, engine => engine.complete());
  assert.equal(writes.length, 0);
  assert.equal((await store.loadState(id)).phase, "QUESTION");
  await store.saveState(id, state);
  await schedulePhaseAction(id, "complete", Date.now(), 0);
  const job = await runtimeQueue.getJob(await redis.get(`quiz:${id}:pending-phase-job`));
  assert.equal(job.opts.attempts, 10);
  assert.equal(job.opts.backoff.type, "exponential");
  assert.equal(job.opts.removeOnFail.count, 100);
  const { runtimeWorker } = require("../src/modules/runtime/runtime.worker");
  t.after(async () => {
    await runtimeWorker.close();
    await runtimeQueue.close();
  });
  const deadline = Date.now() + 10000;
  while (await manager.exists(id)) {
    assert.ok(Date.now() < deadline, "completion did not recover");
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].where, { id, status: "LIVE", completedAt: null });
  assert.deepEqual(writes[1].data, { status: "COMPLETED", completedAt: phaseEndsAt });
  assert.deepEqual(broadcasts, ["COMPLETED"]);

  // Simulate a worker dying after the database commit but before teardown.
  await store.saveState(id, state);
  await manager.withEngine(id, engine => engine.complete());
  assert.equal(await manager.exists(id), false);
  const slide = JSON.parse(await redis.get(store.keys(id).screen));
  assert.equal(slide.expiresAt, phaseEndsAt.getTime() + store.FINAL_VIEW_MS);
  assert.equal(slide.leaderboard[0].totalScore, 100);
});

test("orphan repair is read-only by default and rejects unsafe candidates", async () => {
  const submittedAt = new Date(Date.now() - 7200000);
  const quiz = {
    status: "LIVE", completedAt: null, actualStartTime: new Date(0), updatedAt: new Date(0),
    defaultTimer: 20, coinRewardsEnabled: false,
    quizQuestions: [{ questionId: "q", question: { customTimer: null } }],
  };
  const writes = [];
  const answers = [{ questionId: "q", _max: { submittedAt } }];
  const db = {
    quiz: {
      findUnique: async () => quiz,
      updateMany: async entry => { writes.push(entry); return { count: 1 }; },
    },
    quizSubmission: { groupBy: async () => answers },
  };
  const redis = { exists: async () => 0 };
  const inspect = apply => repairEndedQuiz(db, redis, "id", apply);
  assert.equal((await inspect()).applied, false);
  quiz.coinRewardsEnabled = true;
  await assert.rejects(inspect(true), /payout/);
  quiz.coinRewardsEnabled = false;
  quiz.quizQuestions.push({ questionId: "missing" });
  await assert.rejects(inspect(true), /Missing persisted/);
  quiz.quizQuestions.pop();
  answers[0]._max.submittedAt = new Date();
  await assert.rejects(inspect(true), /Too recent/);
  answers[0]._max.submittedAt = submittedAt;
  redis.exists = async () => 1;
  await assert.rejects(inspect(true), /pending job/);
  assert.equal(writes.length, 0);
  redis.exists = async () => 0;
  await inspect(true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].where.status, "LIVE");
  assert.equal(writes[0].data.status, "COMPLETED");
  quiz.status = "COMPLETED";
  await assert.rejects(inspect(true), /LIVE/);
});
