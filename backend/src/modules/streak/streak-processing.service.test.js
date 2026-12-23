const assert = require("node:assert/strict");
const { test } = require("node:test");

const foundation = { recordQuizParticipation() {}, getUserStreaks() {} };
const coinRewards = { creditCoinTransactions() {} };
const dependencies = {
  "./streak.service": {
    recordQuizParticipation: (...args) => foundation.recordQuizParticipation(...args),
    getUserStreaks: (...args) => foundation.getUserStreaks(...args),
  },
  "../coin-reward/coin-reward.service": {
    creditCoinTransactions: (...args) => coinRewards.creditCoinTransactions(...args),
  },
};
for (const [path, exports] of Object.entries(dependencies)) {
  require.cache[require.resolve(path)] = { exports, loaded: true };
}
const { processQuizStreaks } = require("./streak-processing.service");
for (const path of Object.keys(dependencies)) {
  delete require.cache[require.resolve(path)];
}

const quiz = {
  id: "quiz-1",
  status: "COMPLETED",
  streakEnabled: true,
  scheduledStartTime: new Date("2026-12-21T14:00:00Z"),
};
const tx = {};

function createDb(quizRecord = quiz, userIds = ["user-1"], milestones = []) {
  return {
    quiz: { findUnique: async () => quizRecord },
    quizSubmission: {
      async groupBy({ where, by, orderBy }) {
        assert.deepEqual(where, { quizId: quiz.id, selectedOptionIds: { isEmpty: false } });
        assert.deepEqual(by, ["userId"]);
        assert.deepEqual(orderBy, { userId: "asc" });
        return userIds.map((userId) => ({ userId }));
      },
    },
    streakMilestone: { findMany: async () => milestones },
    async $transaction(work) { return work(tx); },
  };
}

test("skips missing, incomplete and streak-disabled quizzes", async () => {
  for (const record of [null, { ...quiz, status: "LIVE" }, { ...quiz, streakEnabled: false }]) {
    const db = { quiz: { findUnique: async () => record } };
    assert.deepEqual(await processQuizStreaks(quiz.id, db), {
      participants: 0, credited: 0, rewardsAwarded: 0,
    });
  }
});

test("credits qualified participants and awards all reached milestones in the same transaction", async (t) => {
  const milestones = [
    { days: 2, coinReward: 10 },
    { days: 5, coinReward: 30 },
    { days: 10, coinReward: 60 },
    { days: 50, coinReward: 200 },
  ];
  const db = createDb(quiz, ["user-1", "user-2"], milestones);

  t.mock.method(foundation, "recordQuizParticipation", async (input, client) => {
    assert.equal(client, tx);
    assert.deepEqual(input, {
      quizId: quiz.id,
      scheduledStartTime: quiz.scheduledStartTime,
      userIds: ["user-1", "user-2"],
    });
    // User 2 has already qualified in another quiz on the same day.
    return { creditedUserIds: ["user-1"] };
  });
  t.mock.method(foundation, "getUserStreaks", async (ids, _asOf, client) => {
    assert.equal(client, tx);
    assert.deepEqual(ids, ["user-1"]);
    return new Map([["user-1", { currentStreak: 0, longestStreak: 10 }]]);
  });
  t.mock.method(coinRewards, "creditCoinTransactions", async (client, rewards) => {
    assert.equal(client, tx);
    assert.deepEqual(rewards.map(({ referenceId, amount }) => [referenceId, amount]), [
      ["2", 10], ["5", 30], ["10", 60],
    ]);
    assert.ok(rewards.every(({ userId, type, referenceType }) =>
      userId === "user-1" && type === "STREAK_REWARD" && referenceType === "STREAK_MILESTONE",
    ));
    // The 2-day milestone was previously awarded. Only new ledger rows count.
    return rewards.slice(1);
  });

  assert.deepEqual(await processQuizStreaks(quiz.id, db), {
    participants: 2, credited: 1, rewardsAwarded: 2,
  });
});

test("duplicate credits do not generate another reward", async (t) => {
  const db = createDb(quiz, ["user-1"], [{ days: 10, coinReward: 50 }]);
  t.mock.method(foundation, "recordQuizParticipation", async () => ({ creditedUserIds: [] }));
  t.mock.method(foundation, "getUserStreaks", () => assert.fail("Duplicate credit was evaluated for rewards"));
  t.mock.method(coinRewards, "creditCoinTransactions", () => assert.fail("Duplicate credit was rewarded"));

  assert.deepEqual(await processQuizStreaks(quiz.id, db), {
    participants: 1, credited: 0, rewardsAwarded: 0,
  });
});

test("streak credit works without milestone settings and batches large quizzes", async (t) => {
  const ids = Array.from({ length: 401 }, (_, i) => `user-${i}`);
  const db = createDb(quiz, ids);
  const batches = [];
  t.mock.method(foundation, "recordQuizParticipation", async ({ userIds }) => {
    batches.push(userIds.length);
    return { creditedUserIds: userIds };
  });
  t.mock.method(coinRewards, "creditCoinTransactions", () => assert.fail("Rewards were generated without milestones"));

  assert.deepEqual(await processQuizStreaks(quiz.id, db), {
    participants: 401, credited: 401, rewardsAwarded: 0,
  });
  assert.deepEqual(batches, [200, 200, 1]);
});

test("a processing failure propagates to the retryable completion job", async (t) => {
  const error = new Error("Database unavailable");
  t.mock.method(foundation, "recordQuizParticipation", async () => { throw error; });
  await assert.rejects(() => processQuizStreaks(quiz.id, createDb()), error);
});
