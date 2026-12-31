// Purpose: Register quiz-specific socket event handlers (join, submit)
// and perform runtime user validation.
const manager = require("../runtime/runtime.manager");
const store = require("../runtime/runtime.store");
const { QuizPhase } = require("../runtime/runtime.constants");

// Register handlers for quiz-related socket events.
function registerQuizEvents(io, socket) {
  socket.on("joinQuiz", async ({ quizId }) => {
    try {
      const initial = await manager.loadEngine(quizId);
      validateUser(initial.runtime, socket.dbUser);

      socket.join(`quiz:${quizId}`);

      socket.data.quizId = quizId;

      const connectedCount = await initial.joinParticipant(socket.dbUser);
      const fresh = await manager.loadEngine(quizId);
      const snapshot = await fresh.getRuntimeState(connectedCount);
      const { phase, version, standings, currentQuestion, lastQuestionResults,
        finalResults, finishedQuestionIndex, currentQuestionIndex } = fresh.runtime;
      const userId = socket.dbUser.id;
      const metadata = { quizId, version };
      if (phase === QuizPhase.QUESTION) {
        const answer = await store.getSubmission(quizId, userId);
        snapshot.selectedOptionIds = answer?.questionId === currentQuestion.id
          ? answer.selectedOptionIds : [];
      }

      socket.emit("quizJoined", { success: true, data: snapshot });
      const showingBoard = phase === QuizPhase.LEADERBOARD || phase === QuizPhase.RESULTS;
      let questionResult = lastQuestionResults?.[userId];
      if (showingBoard) {
        // Older runtimes may have neither a cached top ten nor a personal result.
        const rows = !standings || !questionResult ? await fresh.getLeaderboard() : null;
        const board = standings ?? fresh.buildLeaderboardPayload(rows);
        questionResult ??= (await fresh.buildQuestionResults(rows)).get(userId);
        socket.emit("leaderboardUpdated", { success: true, data: { ...board, ...metadata } });
      }
      if (questionResult && (showingBoard || finishedQuestionIndex === currentQuestionIndex)) {
        socket.emit("questionResults", {
          success: true, data: { ...questionResult, ...metadata },
        });
      }
      if (phase === QuizPhase.RESULTS && finalResults?.[userId]) {
        const result = await store.resolveRewards(quizId, userId, finalResults[userId]);
        socket.emit("finalResults", {
          success: true, data: { ...result, ...metadata },
        });
      }
      await manager.broadcastIfCurrent(quizId, version, snapshot);
    } catch (error) {
      // A participant may return after the five-second results phase.
      if (error.statusCode === 404) {
        const saved = await store.completedResults(quizId, socket.dbUser.id).catch(() => null);
        if (saved) {
          const metadata = { quizId, version: saved.version };
          socket.emit("quizJoined", {
            success: true, data: { ...metadata, phase: "COMPLETED", serverTime: Date.now() },
          });
          socket.emit("leaderboardUpdated", { success: true, data: { ...saved.standings, ...metadata } });
          socket.emit("finalResults", { success: true, data: { ...saved.result, ...metadata } });
          return;
        }
      }
      socket.emit("joinQuizError", {
        success: false,

        message: error.message,
      });
    }
  });

  socket.on("submitAnswer", async ({ questionId, selectedOptionIds }) => {
    try {
      const quizId = socket.data.quizId;

      if (!quizId) {
        throw new Error("You are not connected to a quiz.");
      }

      // No per-quiz lock here — submitAnswer()'s leaderboard math,
      // duplicate check, and "everyone answered" detection are all atomic
      // on their own (store.recordSubmission), and the one race that DID
      // need the lock — a submission landing at the exact instant a
      // question closes — is now handled by finishQuestion() atomically
      // closing submissions first.
      await manager.withEngine(quizId, (engine) =>
        engine.submitAnswer({
          userId: socket.dbUser.id,

          questionId,

          selectedOptionIds,
        }),
      );

      socket.emit("answerSubmitted", {
        questionId,
        success: true,
      });
    } catch (error) {
      socket.emit("answerSubmissionError", {
        questionId,
        success: false,

        message: error.message,
      });
    }
  });
}

// Validate that a user is allowed to join the quiz based on visibility
// and group membership.
function validateUser(runtime, user) {
  // Public quizzes are open to everyone.
  if (runtime.quiz.visibility === "PUBLIC") {
    return;
  }

  const allowedGroupIds = runtime.quiz.allowedGroups.map(
    (group) => group.groupId,
  );

  const userGroupIds = user.groupMemberships.map(
    (membership) => membership.groupId,
  );

  const allowed = userGroupIds.some((groupId) =>
    allowedGroupIds.includes(groupId),
  );

  if (!allowed) {
    throw new Error("You are not allowed to participate in this quiz.");
  }
}

module.exports = registerQuizEvents;
