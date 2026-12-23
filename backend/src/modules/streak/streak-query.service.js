const prisma = require("../../config/prisma");
const {
  STREAK_TIME_ZONE,
  getStreakDay,
  getUserStreak,
} = require("./streak.service");

// Read the summary, daily credit and reward history in one database snapshot.
// A new streak credit and its milestone rewards commit together, so the API
// should expose a consistent view even while a completion job is running.
async function getStreakSummary(userId, asOf = new Date(), db = prisma) {
  const day = getStreakDay(asOf);

  return db.$transaction(async (tx) => {
    const [streak, todayCredit, milestones, transactions] = await Promise.all([
      getUserStreak(userId, asOf, tx),
      tx.streakDay.findUnique({
        where: { userId_day: { userId, day } },
        select: { sourceQuizId: true, creditedAt: true },
      }),
      tx.streakMilestone.findMany({ orderBy: { days: "asc" } }),
      tx.coinTransaction.findMany({
        where: {
          userId,
          type: "STREAK_REWARD",
          referenceType: "STREAK_MILESTONE",
        },
        select: { referenceId: true, amount: true, createdAt: true },
      }),
    ]);

    // Preserve the actual awarded amount and milestone history even if the
    // administrator later changes or removes a milestone configuration.
    const achievedMilestones = transactions
      .map(({ referenceId, amount, createdAt }) => ({
        days: Number(referenceId),
        coinsAwarded: amount,
        achievedAt: createdAt,
      }))
      .filter(({ days }) => Number.isInteger(days) && days > 0)
      .sort((a, b) => a.days - b.days);

    const achievedDays = new Set(achievedMilestones.map(({ days }) => days));
    const next = milestones.find(({ days }) => !achievedDays.has(days));
    const nextMilestone = next
      ? {
          days: next.days,
          coinReward: next.coinReward,
          progressDays: Math.min(streak.currentStreak, next.days),
          remainingDays: Math.max(0, next.days - streak.currentStreak),
        }
      : null;

    return {
      ...streak,
      timeZone: STREAK_TIME_ZONE,
      todayCredit,
      achievedMilestones,
      nextMilestone,
    };
  }, { isolationLevel: "RepeatableRead" });
}

// A month-bounded calendar query uses the StreakDay user/date primary key.
// Future credits are hidden until their IST calendar date arrives.
async function getStreakCalendar(userId, month, asOf = new Date(), db = prisma) {
  const today = getStreakDay(asOf);
  const todayString = today.toISOString().slice(0, 10);
  const selectedMonth = month === undefined ? todayString.slice(0, 7) : month;

  if (
    typeof selectedMonth !== "string" ||
    !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(selectedMonth)
  ) {
    const error = new Error("month must be in YYYY-MM format");
    error.statusCode = 400;
    throw error;
  }

  const start = new Date(`${selectedMonth}-01T00:00:00.000Z`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);

  const records = await db.streakDay.findMany({
    where: { userId, day: { gte: start, lt: end, lte: today } },
    orderBy: { day: "asc" },
    select: { day: true },
  });

  return {
    month: selectedMonth,
    timeZone: STREAK_TIME_ZONE,
    today: todayString,
    days: records.map(({ day }) => day.toISOString().slice(0, 10)),
  };
}

module.exports = { getStreakSummary, getStreakCalendar };
