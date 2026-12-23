const prisma = require("../../config/prisma");
const { creditCoinTransactions } = require("../coin-reward/coin-reward.service");
const { recordQuizParticipation, getUserStreaks } = require("./streak.service");

const BATCH_SIZE = 200;

// A completed quiz's persisted submissions are the participation source.
// Empty answers and lobby-only users are excluded, regardless of the score.
async function processQuizStreaks(quizId, db = prisma) {
  const quiz = await db.quiz.findUnique({
    where: { id: quizId },
    select: {
      id: true,
      status: true,
      streakEnabled: true,
      scheduledStartTime: true,
    },
  });
  if (!quiz || quiz.status !== "COMPLETED" || !quiz.streakEnabled) {
    return { participants: 0, credited: 0, rewardsAwarded: 0 };
  }

  const participants = await db.quizSubmission.groupBy({
    by: ["userId"],
    where: { quizId, selectedOptionIds: { isEmpty: false } },
    orderBy: { userId: "asc" },
  });
  const milestones = await db.streakMilestone.findMany({
    orderBy: { days: "asc" },
  });
  // Use the scheduled day for a quiz started early and the latest day for
  // delayed completion, so qualifying runs joined by late credits are seen.
  const asOf = new Date(Math.max(Date.now(), quiz.scheduledStartTime.getTime()));

  let credited = 0;
  let rewardsAwarded = 0;
  for (let offset = 0; offset < participants.length; offset += BATCH_SIZE) {
    const userIds = participants
      .slice(offset, offset + BATCH_SIZE)
      .map(({ userId }) => userId);

    // Each batch commits the daily credit, summary, reward ledger, and balance
    // together. If a batch fails, retrying this quiz safely skips committed days.
    const result = await db.$transaction(async (tx) => {
      const { creditedUserIds } = await recordQuizParticipation(
        { quizId: quiz.id, scheduledStartTime: quiz.scheduledStartTime, userIds },
        tx,
      );

      if (creditedUserIds.length === 0 || milestones.length === 0) {
        return { credited: creditedUserIds.length, rewardsAwarded: 0 };
      }

      const streaks = await getUserStreaks(creditedUserIds, asOf, tx);
      const rewards = [];
      for (const userId of creditedUserIds) {
        // Use the longest qualifying run so late credits that join an older
        // streak can still recognize a milestone. The ledger makes each
        // milestone a once-per-user reward.
        const { longestStreak } = streaks.get(userId);
        for (const milestone of milestones) {
          if (milestone.days > longestStreak) break;
          rewards.push({
            userId,
            amount: milestone.coinReward,
            type: "STREAK_REWARD",
            referenceType: "STREAK_MILESTONE",
            referenceId: String(milestone.days),
            description: `Streak milestone: ${milestone.days} days`,
          });
        }
      }

      const inserted = await creditCoinTransactions(tx, rewards);
      return { credited: creditedUserIds.length, rewardsAwarded: inserted.length };
    }, { timeout: 15000 });

    credited += result.credited;
    rewardsAwarded += result.rewardsAwarded;
  }

  return { participants: participants.length, credited, rewardsAwarded };
}

module.exports = { processQuizStreaks };
