const assert = require("node:assert/strict");
const { test } = require("node:test");
const prisma = { quiz: { findUnique() {} }, $transaction() {} };
const prismaPath = require.resolve("../../config/prisma");
require.cache[prismaPath] = { exports: prisma, loaded: true };
const { awardQuizCoins, creditCoinTransactions } = require("./coin-reward.service");
delete require.cache[prismaPath];

test("aggregates multiple inserted rewards per user and excludes duplicate ledger rows", async () => {
  const transactions = [
    { userId: "second", amount: 10, referenceId: "2" },
    { userId: "first", amount: 10, referenceId: "2" },
    { userId: "first", amount: 50, referenceId: "10" },
    { userId: "first", amount: 100, referenceId: "20" },
  ];
  const inserted = transactions.slice(0, 3);
  const tx = {
    async $queryRaw(_sql, values) {
      assert.deepEqual(values.values, ["first", "second"]);
    },
    coinTransaction: {
      async createManyAndReturn({ data, skipDuplicates }) {
        assert.deepEqual(data, transactions);
        assert.equal(skipDuplicates, true);
        return inserted;
      },
    },
    async $executeRaw(_sql, values) {
      assert.deepEqual(values.values, ["second", 10, "first", 60]);
    },
  };
  assert.deepEqual(await creditCoinTransactions(tx, transactions), inserted);
});

test("already awarded transactions do not update coin balances", async () => {
  const tx = {
    $queryRaw: async () => [],
    coinTransaction: { createManyAndReturn: async () => [] },
    $executeRaw: () => assert.fail("Duplicate ledger entries changed the balance"),
  };
  assert.deepEqual(await creditCoinTransactions(tx, [{ userId: "first", amount: 10 }]), []);
  assert.deepEqual(await creditCoinTransactions({}, []), []);
});

test("regular quiz rewards retain existing score and podium bonus behavior", async (t) => {
  t.mock.method(prisma.quiz, "findUnique", async () => ({
    coinRewardsEnabled: true, coinRewardMin: 5, coinRewardMax: 25,
  }));
  const tx = {
    $queryRaw: async () => [],
    coinTransaction: {
      async createManyAndReturn({ data }) {
        assert.deepEqual(data.map(({ userId, amount, type }) => [userId, amount, type]), [
          ["first", 30, "QUIZ_REWARD"], ["second", 18, "QUIZ_REWARD"], ["fourth", 9, "QUIZ_REWARD"],
        ]);
        return data;
      },
    },
    $executeRaw: async () => {},
    user: { findMany: async () => [{ id: "first", coinBalance: 30 }] },
  };
  t.mock.method(prisma, "$transaction", async (work) => work(tx));

  const result = await awardQuizCoins("quiz-1", [
    { userId: "first", totalScore: 100, rank: 1 },
    { userId: "second", totalScore: 50, rank: 2 },
    { userId: "third", totalScore: 0, rank: 3 },
    { userId: "fourth", totalScore: 20, rank: 4 },
  ], 100);
  assert.deepEqual(result.rewards.map(({ totalCoins }) => totalCoins), [30, 18, 9]);
  assert.equal(result.balances.get("first"), 30);
});
