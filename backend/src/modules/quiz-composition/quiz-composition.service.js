const prisma = require("../../config/prisma");
const { questionInclude } = require("../question/question-tags");

/** Add questions to a quiz */
async function addQuestionsToQuiz(quizId, questionIds) {
  if (!Array.isArray(questionIds) || questionIds.length === 0) {
    throw new Error("questionIds must be a non-empty array");
  }

  const uniqueQuestionIds = [...new Set(questionIds)];

  if (uniqueQuestionIds.length !== questionIds.length) {
    throw new Error("Duplicate question IDs found in request");
  }

  const questions = await prisma.question.findMany({
    where: {
      id: {
        in: questionIds,
      },
    },
  });

  if (questions.length !== questionIds.length) {
    throw new Error("One or more question IDs are invalid");
  }

  const quiz = await prisma.quiz.findUnique({
    where: {
      id: quizId,
    },
  });

  if (!quiz) {
    throw new Error("Quiz not found");
  }

  const existingMappings = await prisma.quizQuestionMap.findMany({
    where: {
      quizId,
      questionId: {
        in: questionIds,
      },
    },
  });

  const existingIds = new Set(
    existingMappings.map((mapping) => mapping.questionId),
  );

  const currentCount = await prisma.quizQuestionMap.count({
    where: {
      quizId,
    },
  });

  const mappingsToCreate = questionIds
    .filter((id) => !existingIds.has(id))
    .map((questionId, index) => ({
      quizId,
      questionId,
      orderIndex: currentCount + index + 1,
    }));

  if (mappingsToCreate.length === 0) {
    throw new Error("All selected questions already exist in quiz");
  }

  await prisma.quizQuestionMap.createMany({
    data: mappingsToCreate,
  });

  return {
    addedCount: mappingsToCreate.length,
  };
}

/** Get questions of a quiz */
async function getQuizQuestions(quizId) {
  return prisma.quizQuestionMap.findMany({
    where: {
      quizId,
    },

    include: {
      question: { include: questionInclude },
    },

    orderBy: {
      orderIndex: "asc",
    },
  });
}

/** Remove a question from a quiz */
async function removeQuestionFromQuiz(quizId, questionId) {
  return prisma.$transaction(
    async (tx) => {
      const quiz = await tx.quiz.findUnique({
        where: { id: quizId },
        select: { status: true },
      });
      if (!quiz || !["DRAFT", "SCHEDULED"].includes(quiz.status)) {
        throw new Error("Only draft and scheduled quizzes can be edited.");
      }

      if (quiz.status === "SCHEDULED") {
        const count = await tx.quizQuestionMap.count({ where: { quizId } });
        if (count <= 1) {
          const error = new Error("Quiz must contain at least one question");
          error.statusCode = 400;
          throw error;
        }
      }

      return tx.quizQuestionMap.delete({
        where: {
          quizId_questionId: {
            quizId,
            questionId,
          },
        },
      });
    },
    { isolationLevel: "Serializable" },
  );
}
/** Reorder questions in a quiz */
async function reorderQuizQuestions(quizId, questionIds) {
  if (!Array.isArray(questionIds) || questionIds.length === 0) {
    throw new Error("questionIds must be a non-empty array");
  }

  // Get all questions currently attached to the quiz
  const existingMappings = await prisma.quizQuestionMap.findMany({
    where: {
      quizId,
    },
    select: {
      questionId: true,
    },
  });

  const existingIds = existingMappings.map((mapping) => mapping.questionId);

  // Make sure frontend sent every question exactly once
  if (existingIds.length !== questionIds.length) {
    throw new Error("All quiz questions must be included in reorder request");
  }

  const existingSet = new Set(existingIds);

  for (const questionId of questionIds) {
    if (!existingSet.has(questionId)) {
      throw new Error(`Question ${questionId} does not belong to this quiz`);
    }
  }

  // Prevent duplicate IDs in request
  const uniqueIds = new Set(questionIds);

  if (uniqueIds.size !== questionIds.length) {
    throw new Error("Duplicate question IDs found in reorder request");
  }

  return prisma.$transaction(
    questionIds.map((questionId, index) =>
      prisma.quizQuestionMap.update({
        where: {
          quizId_questionId: {
            quizId,
            questionId,
          },
        },
        data: {
          orderIndex: index + 1,
        },
      }),
    ),
  );
}

// Save the entire selection together so a failed reorder cannot leave partial edits.
async function replaceQuizQuestions(quizId, questionIds, originalIds) {
  for (const ids of [questionIds, originalIds]) {
    if (
      !Array.isArray(ids) ||
      ids.some((id) => typeof id !== "string" || !id.trim()) ||
      new Set(ids).size !== ids.length
    ) {
      throw new Error("Expected a list of unique question IDs.");
    }
  }

  return prisma.$transaction(async (tx) => {
    const quiz = await tx.quiz.findUnique({
      where: { id: quizId },
      select: { status: true },
    });
    if (!quiz || !["DRAFT", "SCHEDULED"].includes(quiz.status)) {
      throw new Error("Only draft and scheduled quizzes can be edited.");
    }
    if (quiz.status === "SCHEDULED" && questionIds.length === 0) {
      const error = new Error("Quiz must contain at least one question");
      error.statusCode = 400;
      throw error;
    }
    const current = await tx.quizQuestionMap.findMany({
      where: { quizId },
      orderBy: { orderIndex: "asc" },
      select: { questionId: true },
    });
    if (
      current.length !== originalIds.length ||
      current.some((row, i) => row.questionId !== originalIds[i])
    ) {
      const error = new Error("Questions have changed. Reopen the quiz to review them.");
      error.statusCode = 409;
      throw error;
    }

    await tx.quizQuestionMap.deleteMany({ where: { quizId } });
    if (questionIds.length) {
      await tx.quizQuestionMap.createMany({
        data: questionIds.map((questionId, index) => ({
          quizId,
          questionId,
          orderIndex: index + 1,
        })),
      });
    }
    return { count: questionIds.length };
  }, { isolationLevel: "Serializable" });
}

module.exports = {
  replaceQuizQuestions,
  addQuestionsToQuiz,
  getQuizQuestions,
  removeQuestionFromQuiz,
  reorderQuizQuestions,
};
