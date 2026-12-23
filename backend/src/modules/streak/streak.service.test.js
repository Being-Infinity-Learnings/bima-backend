const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  getStreakDay,
  calculateStreak,
  recordQuizParticipation,
  getUserStreaks,
  getUserStreak,
} = require("./streak.service");

const dates = (...days) => days.map((day) => new Date(`${day}T00:00:00Z`));

test("uses IST midnight as the streak day boundary regardless of UTC date", () => {
  assert.equal(
    getStreakDay("2026-12-20T18:29:59.999Z").toISOString(),
    "2026-12-20T00:00:00.000Z",
  );
  assert.equal(
    getStreakDay("2026-12-20T18:30:00.000Z").toISOString(),
    "2026-12-21T00:00:00.000Z",
  );
  assert.throws(() => getStreakDay(null), /valid timestamp/);
  assert.throws(() => getStreakDay("invalid"), /valid timestamp/);
});

test("returns an empty streak for users who have never participated", () => {
  assert.deepEqual(calculateStreak([], new Date("2026-12-21T10:00:00Z")), {
    currentStreak: 0,
    longestStreak: 0,
    completedToday: false,
    lastParticipationDate: null,
    today: "2026-12-21",
  });
});

test("keeps yesterday's streak active until today's IST midnight", () => {
  const days = dates("2026-12-19", "2026-12-20");
  assert.deepEqual(calculateStreak(days, new Date("2026-12-21T18:29:59Z")), {
    currentStreak: 2,
    longestStreak: 2,
    completedToday: false,
    lastParticipationDate: "2026-12-20",
    today: "2026-12-21",
  });

  assert.deepEqual(calculateStreak(days, new Date("2026-12-21T18:30:00Z")), {
    currentStreak: 0,
    longestStreak: 2,
    completedToday: false,
    lastParticipationDate: "2026-12-20",
    today: "2026-12-22",
  });
});

test("counts distinct consecutive dates across month, year and leap-day boundaries", () => {
  const result = calculateStreak(
    dates("2027-01-01", "2026-12-30", "2026-12-31", "2026-12-30"),
    new Date("2027-01-01T09:00:00Z"),
  );
  assert.equal(result.currentStreak, 3);
  assert.equal(result.longestStreak, 3);
  assert.equal(result.completedToday, true);

  const leapYear = calculateStreak(
    dates("2028-02-28", "2028-02-29", "2028-03-01"),
    new Date("2028-03-01T09:00:00Z"),
  );
  assert.equal(leapYear.currentStreak, 3);
  assert.equal(leapYear.longestStreak, 3);
});

test("preserves the longest streak after a missed day and recalculates late credits", () => {
  const days = dates("2026-12-17", "2026-12-18", "2026-12-20");
  const asOf = new Date("2026-12-20T14:00:00Z");
  const result = calculateStreak(days, asOf);
  assert.equal(result.currentStreak, 1);
  assert.equal(result.longestStreak, 2);

  const replayed = calculateStreak([...days, ...dates("2026-12-19")], asOf);
  assert.equal(replayed.currentStreak, 4);
  assert.equal(replayed.longestStreak, 4);
});

test("future participation dates do not count before their calendar day", () => {
  const result = calculateStreak(
    dates("2026-12-20", "2026-12-21", "2026-12-22"),
    new Date("2026-12-20T14:00:00Z"),
  );
  assert.equal(result.currentStreak, 1);
  assert.equal(result.longestStreak, 1);
  assert.equal(result.lastParticipationDate, "2026-12-20");
});

function createStreakDb() {
  const storedDays = new Map();
  const summaries = new Map();
  const historyReads = [];
  const transactionCalls = [];
  const tx = {
    userStreak: {
      async createMany({ data, skipDuplicates }) {
        assert.equal(skipDuplicates, true);
        for (const { userId } of data) {
          if (!summaries.has(userId)) {
            summaries.set(userId, {
              userId,
              currentStreak: 0,
              longestStreak: 0,
              lastParticipationDate: null,
            });
          }
        }
      },
      async findMany({ where }) {
        return where.userId.in.map((id) => summaries.get(id)).filter(Boolean);
      },
    },
    streakDay: {
      async createManyAndReturn({ data, skipDuplicates, select }) {
        assert.equal(skipDuplicates, true);
        assert.deepEqual(select, { userId: true });
        const userIds = data.map(({ userId }) => userId);
        assert.deepEqual(
          userIds,
          [...new Set(userIds)].sort(),
        );
        const inserted = [];
        for (const row of data) {
          const key = `${row.userId}:${row.day.toISOString()}`;
          if (!storedDays.has(key)) {
            storedDays.set(key, row);
            inserted.push({ userId: row.userId });
          }
        }
        return inserted;
      },
      async findMany({ where }) {
        historyReads.push(where);
        return [...storedDays.values()].filter(
          ({ userId, day }) =>
            where.userId.in.includes(userId) &&
            (!where.day || day <= where.day.lte),
        );
      },
    },
    async $queryRaw(_sql, userIds) {
      return userIds.values.map((id) => summaries.get(id));
    },
    async $executeRaw(_sql, updates) {
      const values = updates.values;
      for (let i = 0; i < values.length; i += 4) {
        const [userId, currentStreak, longestStreak, lastDay] = values.slice(
          i,
          i + 4,
        );
        summaries.set(userId, {
          userId,
          currentStreak,
          longestStreak,
          lastParticipationDate: lastDay === null ? null : new Date(lastDay),
        });
      }
    },
  };
  const db = {
    ...tx,
    async $transaction(work) {
      transactionCalls.push(true);
      return work(tx);
    },
  };
  return { db, tx, storedDays, summaries, historyReads, transactionCalls };
}

test("records distinct participants and updates summaries in the same transaction", async () => {
  const { db, storedDays, summaries, historyReads, transactionCalls } = createStreakDb();
  const input = {
    quizId: "quiz-1",
    scheduledStartTime: new Date("2026-12-20T14:00:00Z"),
    userIds: ["second", "first", "first"],
  };

  assert.deepEqual(await recordQuizParticipation(input, db), {
    day: "2026-12-20",
    creditedUserIds: ["first", "second"],
  });
  assert.deepEqual(await recordQuizParticipation(input, db), {
    day: "2026-12-20",
    creditedUserIds: [],
  });
  assert.deepEqual(
    await recordQuizParticipation({ ...input, quizId: "quiz-2" }, db),
    { day: "2026-12-20", creditedUserIds: [] },
  );
  assert.equal(storedDays.size, 2);
  assert.equal([...storedDays.values()][0].sourceQuizId, "quiz-1");
  assert.equal(transactionCalls.length, 3);
  assert.equal(historyReads.length, 1);
  assert.deepEqual(summaries.get("first"), {
    userId: "first",
    currentStreak: 1,
    longestStreak: 1,
    lastParticipationDate: new Date("2026-12-20"),
  });
  assert.equal(summaries.get("second").currentStreak, 1);
});

test("updates consecutive days and gaps incrementally, rebuilding for a late credit", async () => {
  const { db, tx, summaries, historyReads, transactionCalls } = createStreakDb();
  const credit = (day, dbClient = db) =>
    recordQuizParticipation(
      {
        quizId: `quiz-${day}`,
        scheduledStartTime: new Date(`${day}T14:00:00Z`),
        userIds: ["first"],
      },
      dbClient,
    );

  await credit("2026-12-17");
  await credit("2026-12-18", tx);
  assert.equal(transactionCalls.length, 1);
  assert.equal(summaries.get("first").currentStreak, 2);
  await credit("2026-12-20");
  assert.equal(summaries.get("first").currentStreak, 1);
  assert.equal(summaries.get("first").longestStreak, 2);
  assert.equal(historyReads.length, 1);

  await credit("2026-12-19");
  assert.deepEqual(summaries.get("first"), {
    userId: "first",
    currentStreak: 4,
    longestStreak: 4,
    lastParticipationDate: new Date("2026-12-20"),
  });
  assert.equal(historyReads.length, 2);
  assert.deepEqual(historyReads[1], { userId: { in: ["first"] } });
  assert.equal(
    (await getUserStreak("first", new Date("2026-12-21"), db)).currentStreak,
    4,
  );
  const expired = await getUserStreak("first", new Date("2026-12-22"), db);
  assert.equal(expired.currentStreak, 0);
  assert.equal(expired.longestStreak, 4);
  assert.equal(historyReads.length, 2);
});

test("a late credit can extend an older longest streak without extending the current run", async () => {
  const { db, summaries } = createStreakDb();
  for (const day of ["2026-12-18", "2026-12-19", "2026-12-21", "2026-12-24", "2026-12-20"]) {
    await recordQuizParticipation(
      {
        quizId: `quiz-${day}`,
        scheduledStartTime: new Date(`${day}T14:00:00Z`),
        userIds: ["first"],
      },
      db,
    );
  }
  assert.deepEqual(summaries.get("first"), {
    userId: "first",
    currentStreak: 1,
    longestStreak: 4,
    lastParticipationDate: new Date("2026-12-24"),
  });
});

test("skips database writes when a quiz has no qualifying participants", async () => {
  const result = await recordQuizParticipation(
    {
      quizId: "quiz-1",
      scheduledStartTime: new Date("2026-12-20T14:00:00Z"),
      userIds: [],
    },
    {},
  );
  assert.deepEqual(result, { day: "2026-12-20", creditedUserIds: [] });
});

test("rejects a missing quiz ID or malformed participant list", async () => {
  const scheduledStartTime = new Date("2026-12-20T14:00:00Z");
  await assert.rejects(
    recordQuizParticipation({ scheduledStartTime, userIds: ["first"] }, {}),
    /quiz ID is required/,
  );
  await assert.rejects(
    recordQuizParticipation({ quizId: "quiz-1", scheduledStartTime }, {}),
    /userIds must be an array/,
  );
});

test("reads streak summaries in a batch without scanning daily history", async () => {
  let readCount = 0;
  const asOf = new Date("2026-12-20T18:30:00Z");
  const db = {
    userStreak: {
      async findMany({ where, select }) {
        readCount++;
        assert.deepEqual(where, {
          userId: { in: ["first", "second", "new-user"] },
        });
        assert.deepEqual(select, {
          userId: true,
          currentStreak: true,
          longestStreak: true,
          lastParticipationDate: true,
        });
        return [
          {
            userId: "first",
            currentStreak: 2,
            longestStreak: 2,
            lastParticipationDate: new Date("2026-12-21"),
          },
          {
            userId: "second",
            currentStreak: 1,
            longestStreak: 1,
            lastParticipationDate: new Date("2026-12-19"),
          },
        ];
      },
    },
  };

  const streaks = await getUserStreaks(
    ["first", "second", "new-user", "first"],
    asOf,
    db,
  );
  assert.equal(readCount, 1);
  assert.equal(streaks.get("first").currentStreak, 2);
  assert.equal(streaks.get("first").completedToday, true);
  assert.equal(streaks.get("second").currentStreak, 0);
  assert.equal(streaks.get("second").longestStreak, 1);
  assert.equal(streaks.get("new-user").longestStreak, 0);
  assert.deepEqual(await getUserStreaks([], asOf, {}), new Map());

  const singleUserDb = { userStreak: { findMany: async () => [] } };
  assert.deepEqual(
    await getUserStreak("new-user", asOf, singleUserDb),
    streaks.get("new-user"),
  );
});

test("historical as-of reads fall back only for users with a later credit", async () => {
  const { db, historyReads } = createStreakDb();
  for (const day of ["2026-12-19", "2026-12-20", "2026-12-21"]) {
    await recordQuizParticipation(
      {
        quizId: `quiz-${day}`,
        scheduledStartTime: new Date(`${day}T14:00:00Z`),
        userIds: day === "2026-12-19" ? ["first", "second"] : ["first"],
      },
      db,
    );
  }

  const asOf = new Date("2026-12-20T14:00:00Z");
  const initialReadCount = historyReads.length;
  const results = await getUserStreaks(["first", "second"], asOf, db);
  assert.deepEqual(results.get("first"), {
    currentStreak: 2,
    longestStreak: 2,
    completedToday: true,
    lastParticipationDate: "2026-12-20",
    today: "2026-12-20",
  });
  assert.equal(results.get("second").currentStreak, 1);
  assert.equal(historyReads.length, initialReadCount + 1);
  assert.deepEqual(historyReads.at(-1), {
    userId: { in: ["first"] },
    day: { lte: new Date("2026-12-20") },
  });
});
