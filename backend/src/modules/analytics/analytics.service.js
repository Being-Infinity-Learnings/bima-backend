// Analytics service — aggregates quiz submission data for the dashboard.
// All queries are read-only and scoped to COMPLETED quizzes.

const prisma = require("../../config/prisma");

/**
 * Returns a list of all completed quizzes with summary stats.
 */
async function getCompletedQuizzes(page = 1, limit = 10, search = "") {
  const skip = (page - 1) * limit;

  const where = {
    status: "COMPLETED",
    ...(search && {
      title: {
        contains: search,
        mode: "insensitive",
      },
    }),
  };

  const [quizzes, totalRecords, completedQuizIds, globalSubmissions] =
    await Promise.all([
      prisma.quiz.findMany({
        where,
        include: {
          _count: { select: { quizQuestions: true } },
          submissions: {
            select: { userId: true, score: true },
          },
        },
        orderBy: { completedAt: "desc" },
        skip,
        take: limit,
      }),

      prisma.quiz.count({
        where,
      }),

      prisma.quiz.findMany({
        where: { status: "COMPLETED" },
        select: { id: true },
      }),

      prisma.quizSubmission.findMany({
        where: {
          quiz: {
            status: "COMPLETED",
          },
        },
        select: {
          userId: true,
        },
      }),
    ]);

  const globalStats = {
    completedQuizzes: completedQuizIds.length,
    totalParticipants: new Set(
      globalSubmissions.map((submission) => submission.userId),
    ).size,
    totalSubmissions: globalSubmissions.length,
    coinsMinted: 0,
  };

  // Aggregate rewards across all completed quizzes, not only this page.
  const quizIds = completedQuizIds.map((q) => q.id);

  const coinAggregates =
    quizIds.length === 0
      ? []
      : await prisma.coinTransaction.groupBy({
          by: ["referenceId"],
          where: {
            type: "QUIZ_REWARD",
            referenceType: "QUIZ",
            referenceId: { in: quizIds },
          },
          _sum: { amount: true },
          _count: { id: true },
        });

  const coinsByQuiz = new Map();

  for (const row of coinAggregates) {
    globalStats.coinsMinted += row._sum.amount ?? 0;

    coinsByQuiz.set(row.referenceId, {
      totalCoins: row._sum.amount ?? 0,
      rewardedCount: row._count.id ?? 0,
    });
  }

  const data = quizzes.map((q) => {
    const uniqueParticipants = new Set(
      q.submissions.map((s) => s.userId),
    ).size;

    const totalScore = q.submissions.reduce(
      (sum, s) => sum + s.score,
      0,
    );

    const avgScore =
      q.submissions.length > 0
        ? Math.round(totalScore / q.submissions.length)
        : 0;

    const coinData = coinsByQuiz.get(q.id) ?? {
      totalCoins: 0,
      rewardedCount: 0,
    };

    return {
      id: q.id,
      title: q.title,
      description: q.description,
      coverImageUrl: q.coverImageUrl,
      scheduledStartTime: q.scheduledStartTime,
      actualStartTime: q.actualStartTime,
      completedAt: q.completedAt,
      totalQuestions: q._count.quizQuestions,
      participantCount: uniqueParticipants,
      avgScore,
      totalSubmissions: q.submissions.length,
      coinsMinted: coinData.totalCoins,
      coinsRewardedCount: coinData.rewardedCount,
    };
  });

  return {
    items: data,
    globalStats,
    pagination: {
      currentPage: page,
      pageSize: limit,
      totalRecords,
      totalPages: Math.ceil(totalRecords / limit),
    },
  };
}

/**
 * Returns analytics for a single completed quiz:
 * - Quiz metadata
 * - Question breakdown
 * - Leaderboard
 * - Participant answer trails
 * - Pagination
 */
async function getQuizAnalytics(
  quizId,
  {
    section = "all",
    page = 1,
    limit = 10,
    includePhone = false,
  } = {},
) {
  const quiz = await prisma.quiz.findUnique({
    where: { id: quizId },
    include: {
      quizQuestions: {
        orderBy: { orderIndex: "asc" },
        include: {
          question: {
            include: {
              options: { orderBy: { orderIndex: "asc" } },
            },
          },
        },
      },
    },
  });

  if (!quiz) {
    const err = new Error("Quiz not found");
    err.statusCode = 404;
    throw err;
  }

  // Load all submissions for this quiz with user information.
  const submissions = await prisma.quizSubmission.findMany({
    where: { quizId },
    include: {
      user: {
        select: {
          id: true,
          fullName: true,
          email: true,
          phone: includePhone,
          rollNumber: true,
          collegeName: true,
        },
      },
    },
    orderBy: { submittedAt: "asc" },
  });

  // Build participant map.
  const participantMap = {};

  for (const sub of submissions) {
    if (!participantMap[sub.userId]) {
      participantMap[sub.userId] = {
        user: sub.user,
        answers: {},
        totalScore: 0,
        totalElapsedMs: 0,
        answeredCount: 0,
      };
    }

    participantMap[sub.userId].answers[sub.questionId] = sub;

    participantMap[sub.userId].totalScore += sub.score;

    participantMap[sub.userId].totalElapsedMs += sub.elapsedMs;

    participantMap[sub.userId].answeredCount += 1;
  }

  const uniqueParticipants = Object.values(participantMap);

  // Fetch coin transactions for this quiz.
  const coinTxns = await prisma.coinTransaction.findMany({
    where: {
      type: "QUIZ_REWARD",
      referenceType: "QUIZ",
      referenceId: quizId,
    },
    select: {
      userId: true,
      amount: true,
    },
  });

  const coinsByUser = new Map();
  let totalCoinsMinted = 0;

  for (const txn of coinTxns) {
    coinsByUser.set(txn.userId, txn.amount);
    totalCoinsMinted += txn.amount;
  }

  // Build leaderboard.
  // Sort by total score descending, then response time ascending.
  const leaderboard = uniqueParticipants
    .map((p) => ({
      userId: p.user.id,
      fullName: p.user.fullName,
      email: p.user.email,
      ...(includePhone ? { phone: p.user.phone } : {}),
      rollNumber: p.user.rollNumber,
      collegeName: p.user.collegeName,
      totalScore: p.totalScore,
      totalElapsedMs: p.totalElapsedMs,
      answeredCount: p.answeredCount,
      correctCount: Object.values(p.answers).filter(
        (a) => a.correct,
      ).length,
    }))
    .sort((a, b) =>
      b.totalScore !== a.totalScore
        ? b.totalScore - a.totalScore
        : a.totalElapsedMs - b.totalElapsedMs,
    )
    .map((p, i) => ({
      ...p,
      rank: i + 1,
      coinsEarned: coinsByUser.get(p.userId) ?? 0,
    }));

  // Build per-question breakdown.
  const questions = quiz.quizQuestions.map(
    ({ question, orderIndex }) => {
      const qSubmissions = submissions.filter(
        (s) => s.questionId === question.id,
      );

      const optionCounts = {};

      for (const opt of question.options) {
        optionCounts[opt.id] = 0;
      }

      for (const sub of qSubmissions) {
        for (const optId of sub.selectedOptionIds) {
          if (optionCounts[optId] !== undefined) {
            optionCounts[optId]++;
          }
        }
      }

      const correctCount = qSubmissions.filter(
        (s) => s.correct,
      ).length;

      const totalAnswered = qSubmissions.length;

      return {
        orderIndex,
        questionId: question.id,
        questionText: question.questionText,
        questionType: question.questionType,
        mediaUrl: question.mediaUrl,
        customTimer: question.customTimer,
        totalAnswered,
        correctCount,
        incorrectCount: totalAnswered - correctCount,

        accuracyPct:
          totalAnswered > 0
            ? Math.round((correctCount / totalAnswered) * 100)
            : 0,

        avgElapsedMs:
          totalAnswered > 0
            ? Math.round(
                qSubmissions.reduce(
                  (s, x) => s + x.elapsedMs,
                  0,
                ) / totalAnswered,
              )
            : 0,

        options: question.options.map((opt) => ({
          id: opt.id,
          optionText: opt.optionText,
          isCorrect: opt.isCorrect,
          selectedCount: optionCounts[opt.id] ?? 0,

          selectedPct:
            totalAnswered > 0
              ? Math.round(
                  ((optionCounts[opt.id] ?? 0) /
                    totalAnswered) *
                    100,
                )
              : 0,
        })),
      };
    },
  );

  // Build per-participant answer trails.
  const participantTrail = leaderboard.map((p) => {
    const pData = participantMap[p.userId];

    const trail = questions.map((q) => {
      const ans = pData.answers[q.questionId];

      return {
        questionId: q.questionId,
        orderIndex: q.orderIndex,
        selectedOptionIds: ans?.selectedOptionIds ?? [],
        correct: ans?.correct ?? null,
        score: ans?.score ?? 0,
        elapsedMs: ans?.elapsedMs ?? null,
        answered: !!ans,
      };
    });

    return {
      userId: p.userId,
      fullName: p.fullName,
      email: p.email,
      rollNumber: p.rollNumber,
      collegeName: p.collegeName,
      rank: p.rank,
      totalScore: p.totalScore,
      totalElapsedMs: p.totalElapsedMs,
      correctCount: p.correctCount,
      answeredCount: p.answeredCount,
      coinsEarned: coinsByUser.get(p.userId) ?? 0,
      trail,
    };
  });

  // Pagination calculations.
  const totalLeaderboardRecords = participantTrail.length;

  const totalQuestionRecords = questions.length;

  const totalLeaderboardPages = Math.ceil(
    totalLeaderboardRecords / limit,
  );

  const totalQuestionPages = Math.ceil(
    totalQuestionRecords / limit,
  );

  const startIndex = (page - 1) * limit;
  const endIndex = startIndex + limit;

  const paginatedLeaderboard = leaderboard
    .slice(startIndex, endIndex)
    .map((participant) => ({
      ...participant,
      trail:
        participantTrail.find(
          (p) => p.userId === participant.userId,
        )?.trail ?? [],
    }));

  const paginatedQuestions = questions.slice(
    startIndex,
    endIndex,
  );

  return {
    quiz: {
      id: quiz.id,
      title: quiz.title,
      description: quiz.description,
      coverImageUrl: quiz.coverImageUrl,
      status: quiz.status,
      scheduledStartTime: quiz.scheduledStartTime,
      actualStartTime: quiz.actualStartTime,
      completedAt: quiz.completedAt,
      defaultTimer: quiz.defaultTimer,
      coinRewardsEnabled: quiz.coinRewardsEnabled,
      coinRewardMin: quiz.coinRewardMin,
      coinRewardMax: quiz.coinRewardMax,
    },

    summary: {
      participantCount: uniqueParticipants.length,
      totalQuestions: questions.length,
      totalSubmissions: submissions.length,

      avgScore:
        leaderboard.length > 0
          ? Math.round(
              leaderboard.reduce((sum, participant) => {
                return sum + participant.totalScore;
              }, 0) / leaderboard.length,
            )
          : 0,

      topScore: leaderboard[0]?.totalScore ?? 0,
      coinsMinted: totalCoinsMinted,
      coinsRewardedCount: coinTxns.length,
    },

    leaderboard:
      section === "questions"
        ? []
        : section === "leaderboard"
          ? leaderboard.slice(startIndex, endIndex)
          : leaderboard,

    questions:
      section === "leaderboard"
        ? []
        : section === "questions"
          ? paginatedQuestions
          : questions,

    // Provide all question labels and option texts for participant
    // answer trails, independently of questions pagination.
    trailQuestions:
      section === "leaderboard"
        ? questions.map((q) => ({
            questionId: q.questionId,
            questionText: q.questionText,
            options: q.options.map((option) => ({
              id: option.id,
              optionText: option.optionText,
            })),
          }))
        : [],

    participantTrail:
      section === "leaderboard"
        ? paginatedLeaderboard
        : section === "questions"
          ? []
          : participantTrail,

    pagination: {
      section,
      currentPage: page,
      pageSize: limit,

      totalRecords:
        section === "leaderboard"
          ? totalLeaderboardRecords
          : section === "questions"
            ? totalQuestionRecords
            : Math.max(
                totalLeaderboardRecords,
                totalQuestionRecords,
              ),

      totalPages:
        section === "leaderboard"
          ? totalLeaderboardPages
          : section === "questions"
            ? totalQuestionPages
            : Math.ceil(
                Math.max(
                  totalLeaderboardRecords,
                  totalQuestionRecords,
                ) / limit,
              ),
    },
  };
}

module.exports = {
  getCompletedQuizzes,
  getQuizAnalytics,
};