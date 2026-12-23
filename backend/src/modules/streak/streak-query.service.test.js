const assert = require("node:assert/strict");
const { test } = require("node:test");
const { getStreakSummary, getStreakCalendar } = require("./streak-query.service");

test("summary includes daily credit, actual awarded amounts and next milestone progress", async () => {
  const asOf = new Date("2026-12-23T14:00:00Z");
  const day = new Date("2026-12-23");
  const credit = { sourceQuizId: "quiz-1", creditedAt: asOf };
  const tx = {
    userStreak: {
      async findMany({ where }) {
        assert.deepEqual(where, { userId: { in: ["student"] } });
        return [{ userId: "student", currentStreak: 10, longestStreak: 10, lastParticipationDate: day }];
      },
    },
    streakDay: {
      async findUnique({ where }) {
        assert.deepEqual(where, { userId_day: { userId: "student", day } });
        return credit;
      },
    },
    streakMilestone: {
      findMany: async () => [{ days: 10, coinReward: 75 }, { days: 50, coinReward: 250 }],
    },
    coinTransaction: {
      async findMany({ where }) {
        assert.deepEqual(where, { userId: "student", type: "STREAK_REWARD", referenceType: "STREAK_MILESTONE" });
        // The 5-day configuration was removed and the 10-day amount changed.
        return [
          { referenceId: "10", amount: 50, createdAt: asOf },
          { referenceId: "5", amount: 20, createdAt: asOf },
        ];
      },
    },
  };
  const db = {
    async $transaction(work, options) {
      assert.equal(options.isolationLevel, "RepeatableRead");
      return work(tx);
    },
  };

  assert.deepEqual(await getStreakSummary("student", asOf, db), {
    currentStreak: 10,
    longestStreak: 10,
    completedToday: true,
    lastParticipationDate: "2026-12-23",
    today: "2026-12-23",
    timeZone: "Asia/Kolkata",
    todayCredit: credit,
    achievedMilestones: [
      { days: 5, coinsAwarded: 20, achievedAt: asOf },
      { days: 10, coinsAwarded: 50, achievedAt: asOf },
    ],
    nextMilestone: { days: 50, coinReward: 250, progressDays: 10, remainingDays: 40 },
  });
});

test("summary provides zero values for new users and handles an empty milestone list", async () => {
  const tx = {
    userStreak: { findMany: async () => [] },
    streakDay: { findUnique: async () => null },
    streakMilestone: { findMany: async () => [] },
    coinTransaction: { findMany: async () => [] },
  };
  const db = { $transaction: async (work) => work(tx) };
  const result = await getStreakSummary("new-user", new Date("2026-12-23T18:30:00Z"), db);
  assert.deepEqual(result, {
    currentStreak: 0,
    longestStreak: 0,
    completedToday: false,
    lastParticipationDate: null,
    today: "2026-12-24",
    timeZone: "Asia/Kolkata",
    todayCredit: null,
    achievedMilestones: [],
    nextMilestone: null,
  });
});

test("calendar defaults to the current IST month and bounds participation to that month", async () => {
  const db = {
    streakDay: {
      async findMany({ where, orderBy, select }) {
        assert.deepEqual(where, {
          userId: "student",
          day: { gte: new Date("2027-01-01"), lt: new Date("2027-02-01"), lte: new Date("2027-01-01") },
        });
        assert.deepEqual(orderBy, { day: "asc" });
        assert.deepEqual(select, { day: true });
        return [{ day: new Date("2027-01-01") }];
      },
    },
  };
  assert.deepEqual(await getStreakCalendar("student", undefined, new Date("2026-12-31T18:30:00Z"), db), {
    month: "2027-01",
    timeZone: "Asia/Kolkata",
    today: "2027-01-01",
    days: ["2027-01-01"],
  });
});

test("calendar rejects invalid or ambiguous months before querying the database", async () => {
  for (const month of ["", "2026-1", "2026-00", "2026-13", "0000-01", "2026-12-01", null, ["2026-12", "2026-11"]]) {
    await assert.rejects(() => getStreakCalendar("student", month, new Date(), {}), { statusCode: 400 });
  }
});
