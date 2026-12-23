const { Prisma } = require("@prisma/client");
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

// Calculate the consecutive run ending on the last stored calendar day.
// This is also used to rebuild summaries when a late credit fills a gap.
function summarizeDays(days) {
  const distinctDays = [...new Set(days.map((day) => day.getTime()))]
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

  return {
    currentStreak: consecutiveDays,
    longestStreak,
    lastParticipationDate: lastDay === null ? null : new Date(lastDay),
  };
}

function formatStreak(summary, today) {
  const lastDay = summary?.lastParticipationDate ?? null;
  const elapsed =
    lastDay === null ? Infinity : today.getTime() - lastDay.getTime();

  // The stored run remains active through the day after participation.
  // Applying expiry on read avoids having to reset every user at midnight.
  return {
    currentStreak: elapsed >= 0 && elapsed <= DAY_MS ? summary.currentStreak : 0,
    longestStreak: summary?.longestStreak ?? 0,
    completedToday: elapsed === 0,
    lastParticipationDate: lastDay?.toISOString().slice(0, 10) ?? null,
    today: today.toISOString().slice(0, 10),
  };
}

// Dates from StreakDay.day are UTC-midnight Date values. Historical reads
// include only days that had been credited as of the requested calendar date.
function calculateStreak(days, asOf = new Date()) {
  const today = getStreakDay(asOf);
  return formatStreak(summarizeDays(days.filter((day) => day <= today)), today);
}

async function getDaysByUser(userIds, db, throughDay) {
  const daysByUser = new Map(userIds.map((userId) => [userId, []]));
  if (userIds.length === 0) return daysByUser;

  const records = await db.streakDay.findMany({
    where: {
      userId: { in: userIds },
      ...(throughDay && { day: { lte: throughDay } }),
    },
    select: { userId: true, day: true },
  });

  for (const { userId, day } of records) {
    daysByUser.get(userId).push(day);
  }

  return daysByUser;
}

// Lock each user's summary before recording the credit. This serializes
// concurrent updates for that user, including quizzes on different days.
async function recordCredits(quizId, day, userIds, tx) {
  await tx.userStreak.createMany({
    data: userIds.map((userId) => ({ userId })),
    skipDuplicates: true,
  });

  const summaries = await tx.$queryRaw`
    SELECT "userId", "currentStreak", "longestStreak", "lastParticipationDate"
    FROM "UserStreak"
    WHERE "userId" IN (${Prisma.join(userIds)})
    ORDER BY "userId"
    FOR UPDATE`;

  const inserted = await tx.streakDay.createManyAndReturn({
    data: userIds.map((userId) => ({ userId, day, sourceQuizId: quizId })),
    skipDuplicates: true,
    select: { userId: true },
  });
  const creditedUserIds = inserted.map(({ userId }) => userId);
  const credited = new Set(creditedUserIds);

  // A late day may join previously separate runs and change the longest
  // streak. Rebuild only these summaries or newly initialized summaries.
  const rebuildIds = summaries
    .filter(
      ({ userId, lastParticipationDate }) =>
        lastParticipationDate === null ||
        (credited.has(userId) && day <= lastParticipationDate),
    )
    .map(({ userId }) => userId);
  const histories = await getDaysByUser(rebuildIds, tx);

  const updates = [];
  for (const summary of summaries) {
    const { userId, lastParticipationDate } = summary;

    if (histories.has(userId)) {
      updates.push({ userId, ...summarizeDays(histories.get(userId)) });
    } else if (credited.has(userId)) {
      const consecutive =
        day - lastParticipationDate === DAY_MS ? summary.currentStreak + 1 : 1;
      updates.push({
        userId,
        currentStreak: consecutive,
        longestStreak: Math.max(summary.longestStreak, consecutive),
        lastParticipationDate: day,
      });
    }
  }

  if (updates.length > 0) {
    const values = Prisma.join(
      updates.map((summary) => Prisma.sql`(
        ${summary.userId}::text,
        ${summary.currentStreak}::int,
        ${summary.longestStreak}::int,
        ${summary.lastParticipationDate?.toISOString().slice(0, 10) ?? null}::date
      )`),
    );

    await tx.$executeRaw`
      UPDATE "UserStreak" AS s
      SET "currentStreak" = v.current_streak,
          "longestStreak" = v.longest_streak,
          "lastParticipationDate" = v.last_day
      FROM (VALUES ${values}) AS v(user_id, current_streak, longest_streak, last_day)
      WHERE s."userId" = v.user_id`;
  }

  return creditedUserIds;
}

// The caller supplies qualified participants and the quiz's scheduled start
// time. Replaying a completed quiz credits its original day, even after midnight.
// Only newly inserted credits are returned, so callers can distinguish a new
// streak day from a repeated quiz or another quiz on the same day. Quiz
// completion integration will call this service as part of issue #94.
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

  // If a caller supplies a transaction, keep the credit and summary in that
  // transaction. Otherwise, create one so neither write can commit alone.
  const record = (tx) => recordCredits(quizId, day, uniqueUserIds, tx);
  const creditedUserIds =
    typeof db.$transaction === "function"
      ? await db.$transaction(record)
      : await record(db);

  return { day: dayString, creditedUserIds };
}

// Normal reads use one summary row per user. Only an explicitly historical
// as-of date preceding a user's most recent credit needs daily history.
async function getUserStreaks(userIds, asOf = new Date(), db = prisma) {
  const uniqueUserIds = [...new Set(userIds)];
  if (uniqueUserIds.length === 0) return new Map();
  const today = getStreakDay(asOf);

  const summaries = await db.userStreak.findMany({
    where: { userId: { in: uniqueUserIds } },
    select: {
      userId: true,
      currentStreak: true,
      longestStreak: true,
      lastParticipationDate: true,
    },
  });
  const summaryByUser = new Map(
    summaries.map((summary) => [summary.userId, summary]),
  );
  const historicalIds = summaries
    .filter(({ lastParticipationDate }) => lastParticipationDate > today)
    .map(({ userId }) => userId);
  const histories = await getDaysByUser(historicalIds, db, today);

  return new Map(
    uniqueUserIds.map((userId) => {
      const summary = histories.has(userId)
        ? summarizeDays(histories.get(userId))
        : summaryByUser.get(userId);
      return [userId, formatStreak(summary, today)];
    }),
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
