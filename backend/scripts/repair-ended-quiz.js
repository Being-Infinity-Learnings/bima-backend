// From backend: node scripts/repair-ended-quiz.js <quiz-id> [--apply]
// Only for an abandoned run without a recoverable runtime. No scores, rewards
// or viewer links are written. Run against the same DB and Redis as the worker.
const { RuntimeConfig } = require("../src/modules/runtime/runtime.constants");

async function repairEndedQuiz(db, redis, id, apply = false) {
  const quiz = await db.quiz.findUnique({
    where: { id },
    select: {
      status: true, completedAt: true, actualStartTime: true, updatedAt: true,
      coinRewardsEnabled: true, defaultTimer: true,
      quizQuestions: {
        orderBy: { orderIndex: "asc" },
        select: { questionId: true, question: { select: { customTimer: true } } },
      },
    },
  });
  if (!quiz || quiz.status !== "LIVE" || quiz.completedAt || !quiz.actualStartTime) {
    throw new Error("Expected a started LIVE quiz without a completion time");
  }
  if (quiz.coinRewardsEnabled) throw new Error("Reward quizzes require payout reconciliation");

  const answers = await db.quizSubmission.groupBy({
    by: ["questionId"], where: { quizId: id },
    _max: { submittedAt: true },
  });
  const latest = new Map(answers.map(row => [row.questionId, row._max.submittedAt]));
  if (!quiz.quizQuestions.length || !quiz.quizQuestions.every(q => latest.has(q.questionId))) {
    throw new Error("Missing persisted answers for one or more questions");
  }
  const last = quiz.quizQuestions.at(-1);
  const submittedAt = latest.get(last.questionId);
  if (submittedAt < quiz.actualStartTime || answers.some(a => a._max.submittedAt > submittedAt)) {
    throw new Error("Final question does not match the last recorded activity");
  }
  // The exact end time was lost. Use the last answer plus the maximum
  // remaining question, reveal and results time as a conservative estimate.
  const completedAt = new Date(submittedAt.getTime() +
    (last.question.customTimer || quiz.defaultTimer) * 1000 +
    RuntimeConfig.REVEAL_DELAY_MS + RuntimeConfig.RESULTS_DURATION_MS);
  if (Date.now() - completedAt.getTime() < 60 * 60 * 1000) {
    throw new Error("Too recent to repair safely");
  }
  const prefix = 'quiz:' + id + ':';
  if (await redis.exists(prefix + "state", prefix + "pending-phase-job", prefix + "submissions:open")) {
    throw new Error("Runtime or pending job still present");
  }

  if (apply) {
    const result = await db.quiz.updateMany({
      where: {
        id, status: "LIVE", completedAt: null, updatedAt: quiz.updatedAt,
        coinRewardsEnabled: false, submissions: { none: { submittedAt: { gt: submittedAt } } },
      },
      data: { status: "COMPLETED", completedAt },
    });
    if (result.count !== 1) throw new Error("Quiz changed during repair");
  }
  return { id, estimatedCompletion: completedAt, applied: apply };
}

if (require.main === module) {
  require("dotenv").config({ quiet: true });
  const [id, flag, extra] = process.argv.slice(2);
  if (!id || id.startsWith("-") || (flag && flag !== "--apply") || extra ||
      !process.env.DATABASE_URL || !process.env.REDIS_URL) {
    throw new Error("Specify <quiz-id> [--apply] and configure DATABASE_URL and REDIS_URL");
  }
  const db = require("../src/config/prisma");
  const Redis = require("ioredis");
  const redis = new Redis(process.env.REDIS_URL, { retryStrategy: () => null, commandTimeout: 5000 });
  repairEndedQuiz(db, redis, id, flag === "--apply")
    .then(console.log)
    .catch(err => { console.error(err.message); process.exitCode = 1; })
    .finally(() => { redis.disconnect(); return db.$disconnect(); });
}

module.exports = repairEndedQuiz;
