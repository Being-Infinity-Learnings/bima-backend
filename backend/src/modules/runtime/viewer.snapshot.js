const { createHash } = require("node:crypto");

// Stable within one quiz, including reconnects and duplicate names.
// Keep internal IDs out of the shared viewer.
function viewerPlayer(quizId, { userId, fullName }) {
  const avatar = createHash("sha256").update(quizId + "/" + userId).digest("hex").slice(0, 12);
  return { fullName, avatar };
}

// Submissions come from a Redis hash keyed by participant. Count a person
// only once for each option, even if their submission repeated an ID.
function countVotes(submissions) {
  const counts = new Map();
  for (const [, submission] of submissions) {
    for (const id of new Set(submission.selectedOptionIds)) {
      counts.set(id, (counts.get(id) || 0) + 1);
    }
  }
  return Object.fromEntries(counts);
}

// Use the same accepted answers as the score calculation. Fill every option
// explicitly, including questions where nobody submitted an answer.
function voteSummary(question, submissions) {
  const counts = countVotes(submissions);
  return {
    viewerCounts: Object.fromEntries(question.options.map(({ id }) => [id, counts[id] ?? 0])),
    viewerResponses: submissions.size,
  };
}

function isScoredRound(state) {
  return state.phase === "LEADERBOARD" || state.phase === "RESULTS" ||
    (state.phase === "QUESTION" && state.finishedQuestionIndex === state.currentQuestionIndex);
}

// Use the same cumulative scores sent to players, including finishing bonuses.
function viewerScores(state) {
  if (state.phase === "RESULTS" || state.phase === "COMPLETED") {
    if (state.finalResults) return state.finalResults;
  }
  return state.finishedQuestionIndex === state.currentQuestionIndex
    ? state.lastQuestionResults : null;
}

function hasViewerRoster(rows, scores) {
  if (!Array.isArray(rows)) return false;
  if (!scores) return rows.every(row => Number.isFinite(row?.totalScore) && Number.isInteger(row.rank));
  const expected = new Set(Object.keys(scores));
  return rows.length === expected.size && rows.every(row => expected.delete(row?.userId));
}

// Project only the current round from the player runtime. The raw
// runtime includes future questions, answer keys and private user results.
function viewerSnapshot(state) {
  const { quiz, currentQuestionIndex } = state;
  const revealing = state.phase === "QUESTION" && isScoredRound(state);
  const phase = revealing
    ? (currentQuestionIndex === state.questions.length - 1 ? "RESULTS" : "LEADERBOARD")
    : state.phase;
  const question = state.currentQuestion;
  const snapshot = {
    version: state.version,
    title: quiz.title,
    phase,
    endsAt: revealing ? null : phase === "WAITING" ? quiz.scheduledStartTime : state.phaseEndsAt,
    totalQuestions: state.questions.length,
  };
  if (phase === "LOBBY" && state.phaseEndsAt && state.phaseStartedAt) {
    snapshot.durationMs = Date.parse(state.phaseEndsAt) - Date.parse(state.phaseStartedAt);
  }
  const standings = ["LEADERBOARD", "RESULTS", "COMPLETED"].includes(phase);
  const final = phase === "RESULTS" || phase === "COMPLETED";
  if (final) snapshot.coinRewardsEnabled = quiz.coinRewardsEnabled === true;
  if (standings && state.viewerBoard) {
    const scores = viewerScores(state);
    snapshot.leaderboard = state.viewerBoard.map(row => {
      const result = scores?.[row.userId] ?? row;
      return {
        ...viewerPlayer(quiz.id, row),
        rank: result.rank,
        previousRank: row.previousRank,
        totalScore: result.totalScore,
        // The last answer reveal can precede the reward transaction.
        ...(snapshot.coinRewardsEnabled && {
          coinsEarned: result.rewardsPending ? null : result.coinsEarned ?? null,
        }),
      };
    }).sort((a, b) => a.rank - b.rank);
    if (snapshot.coinRewardsEnabled && Object.values(scores ?? {}).some(row => row.rewardsPending)) {
      snapshot.rewardsPending = true;
    }
    snapshot.totalParticipants = state.viewerBoard.length;
  }
  // Lobby and waiting responses must never contain question content.
  if (question && (phase === "QUESTION" || phase === "LEADERBOARD" || phase === "RESULTS")) {
    if (standings) {
      snapshot.responses = state.viewerResponses;
    } else {
      snapshot.durationMs = state.currentDurationMs;
    }
    snapshot.number = currentQuestionIndex + 1;
    snapshot.question = {
      text: question.questionText,
      image: question.mediaUrl,
      options: question.options.map(({ id, optionText, isCorrect }) => ({
        text: optionText,
        ...(standings && { correct: isCorrect, votes: state.viewerCounts?.[id] }),
      })),
    };
  }
  return snapshot;
}

function historyResults({ leaderboard, totalParticipants }) {
  return {
    createMany: {
      data: leaderboard.map(({ avatar, rank, totalScore }) => ({
        avatar, rank, totalScore, totalParticipants,
      })),
      skipDuplicates: true,
    },
  };
}

module.exports = { historyResults, hasViewerRoster, voteSummary, isScoredRound, viewerScores, viewerSnapshot, viewerPlayer };
