const prisma = require("../../config/prisma");

const STREAK_TIME_ZONE = "Asia/Kolkata";
const DAY_MS = 24 * 60 * 60 * 1000;
const dayFormatter = new Intl.DateTimeFormat("en", {
  timeZone: STREAK_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// Represent an IST calendar date as UTC midnight for Prisma's DATE column.
function getStreakDay(timestamp) {
  const date = new Date(timestamp);
  if (timestamp == null || Number.isNaN(date.getTime())) {
    throw new Error("A valid timestamp is required");
  }

  const { year, month, day } = Object.fromEntries(
    dayFormatter.formatToParts(date).map(({ type, value }) => [type, value]),
  );
  return new Date(`${year}-${month}-${day}T00:00:00.000Z`);
}

// Dates from StreakDay.day are UTC-midnight Date values. Calculating both
// streaks from these records also accounts for credits inserted out of order.
function calculateStreak(days, asOf = new Date()) {
  const today = getStreakDay(asOf);
  const todayMs = today.getTime();
  const distinctDays = [...new Set(days.map((day) => day.getTime()))]
    .filter((day) => day <= todayMs)
    .sort((a, b) => a - b);

  let lastDay = null;
  let consecutiveDays = 0;
  let longestStreak = 0;

  for (const day of distinctDays) {
    consecutiveDays =
      lastDay !== null && day - lastDay === DAY_MS ? consecutiveDays + 1 : 1;
    longestStreak = Math.max(longestStreak, consecutiveDays);
    lastDay = day;
  }

  // Yesterday's streak remains active until the end of today.
  const currentStreak =
    lastDay !== null && todayMs - lastDay <= DAY_MS ? consecutiveDays : 0;

  return {
    currentStreak,
    longestStreak,
    completedToday: lastDay === todayMs,
    lastParticipationDate:
      lastDay === null ? null : new Date(lastDay).toISOString().slice(0, 10),
    today: today.toISOString().slice(0, 10),
  };
}

// The caller supplies qualified participants and the quiz's scheduled start
// time. Replaying a completed quiz credits its original day, even after midnight.
// Only newly inserted credits are returned, so callers can distinguish a new
// streak day from a repeated quiz or another quiz on the same day.
async function recordQuizParticipation(
  { quizId, scheduledStartTime, userIds },
  db = prisma,
) {
  if (typeof quizId !== "string" || !quizId.trim()) {
    throw new Error("A quiz ID is required");
  }
  if (!Array.isArray(userIds)) {
    throw new Error("userIds must be an array");
  }

  const day = getStreakDay(scheduledStartTime);
  const uniqueUserIds = [...new Set(userIds)].sort();
  const dayString = day.toISOString().slice(0, 10);

  if (uniqueUserIds.length === 0) {
    return { day: dayString, creditedUserIds: [] };
  }

  const inserted = await db.streakDay.createManyAndReturn({
    data: uniqueUserIds.map((userId) => ({ userId, day, sourceQuizId: quizId })),
    skipDuplicates: true,
    select: { userId: true },
  });

  return {
    day: dayString,
    creditedUserIds: inserted.map(({ userId }) => userId),
  };
}

// Read multiple users' streaks in one query so quiz processing can evaluate
// participants in batches. Both read/write services accept a Prisma transaction.
async function getUserStreaks(userIds, asOf = new Date(), db = prisma) {
  const daysByUser = new Map(
    [...new Set(userIds)].map((userId) => [userId, []]),
  );
  if (daysByUser.size === 0) return new Map();

  const records = await db.streakDay.findMany({
    where: {
      userId: { in: [...daysByUser.keys()] },
      day: { lte: getStreakDay(asOf) },
    },
    select: { userId: true, day: true },
  });

  for (const { userId, day } of records) {
    daysByUser.get(userId).push(day);
  }

  return new Map(
    [...daysByUser].map(([userId, days]) => [
      userId,
      calculateStreak(days, asOf),
    ]),
  );
}

async function getUserStreak(userId, asOf = new Date(), db = prisma) {
  const streaks = await getUserStreaks([userId], asOf, db);
  return streaks.get(userId);
}

module.exports = {
  STREAK_TIME_ZONE,
  getStreakDay,
  calculateStreak,
  recordQuizParticipation,
  getUserStreaks,
  getUserStreak,
};
