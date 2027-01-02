const prisma = require("../../config/prisma");
const { tagLinks, questionInclude } = require("./question-tags");
const imageService = require("../upload/image.service");
const {
  getDuplicateKey,
  createDuplicateError,
  loadExistingDuplicateKeys,
} = require("./question-duplicates");
/**
 * Resolves the mediaUrl for a question create/update payload.
 * - If `imageBase64` is present, the image is uploaded to S3 now (i.e. only
 *   once the question is actually being saved) and the resulting URL is used.
 * - Otherwise falls back to an explicit `mediaUrl` (e.g. unchanged on edit,
 *   or null to remove the image).
 */
async function resolveMediaUrl(data) {
  if (data.imageBase64) {
    return imageService.uploadBase64Image(data.imageBase64, "question-images");
  }

  if (data.mediaUrl !== undefined) {
    return data.mediaUrl;
  }

  return undefined;
}

async function createQuestion(data, userId) {
  const mediaUrl = await resolveMediaUrl(data);

  return prisma.$transaction(async (tx) => {
    const key = getDuplicateKey(data);
    if (key) {
      const existingKeys = await loadExistingDuplicateKeys(tx);
      if (existingKeys.has(key)) {
        throw createDuplicateError(
          "A question with the same text and options already exists.",
        );
      }
    }
    const question = await tx.question.create({
      data: {
        tags: { connect: tagLinks(data.tagIds) },
        questionText: data.questionText,

        questionType: data.questionType ?? "SINGLE_CORRECT",

        mediaUrl: mediaUrl ?? null,

        customTimer: data.customTimer !== undefined ? data.customTimer : null,

        createdById: userId,
      },
    });

    await tx.questionOption.createMany({
      data: data.options.map((option, index) => ({
        questionId: question.id,
        optionText: option.optionText,
        isCorrect: option.isCorrect,
        orderIndex: index + 1,
      })),
    });

    return getQuestionById(question.id, tx);
  });
}

async function getQuestions() {
  return prisma.question.findMany({
    include: {
      ...questionInclude,
      createdBy: {
        select: {
          id: true,
          fullName: true,
        },
      },
    },

    orderBy: {
      createdAt: "desc",
    },
  });
}

async function getQuestionById(id, db = prisma) {
  return db.question.findUnique({
    where: { id },

    include: questionInclude,
  });
}

async function updateQuestion(id, data) {
  const mediaUrl = await resolveMediaUrl(data);

  return prisma.$transaction(async (tx) => {
      const existing = await tx.question.findUnique({
      where: { id },
      select: {
        questionType: true,
        questionText: true,
        mediaUrl: true,
        options: { select: { optionText: true } },
      },
    });
    if (!existing) {
      const error = new Error("Question not found");
      error.statusCode = 404;
      throw error;
    }

    const candidate = {
      questionType: data.questionType ?? existing.questionType,
      questionText: data.questionText ?? existing.questionText,
      options: data.options ?? existing.options,
      mediaUrl: data.mediaUrl !== undefined ? data.mediaUrl : existing.mediaUrl,
      imageBase64: data.imageBase64,
    };

    const oldKey = getDuplicateKey(existing);
    const newKey = getDuplicateKey(candidate);
    if (newKey && newKey !== oldKey) {
      const existingKeys = await loadExistingDuplicateKeys(tx, id);
      if (existingKeys.has(newKey)) {
        throw createDuplicateError(
          "A question with the same text and options already exists.",
        );
      }
    }

    const updateData = {};
    if (data.tagIds !== undefined) updateData.tags = { set: tagLinks(data.tagIds) };

    if (data.questionText !== undefined)
      updateData.questionText = data.questionText;

    if (data.questionType !== undefined)
      updateData.questionType = data.questionType;

    if (mediaUrl !== undefined) updateData.mediaUrl = mediaUrl;

    if (data.customTimer !== undefined)
      updateData.customTimer = data.customTimer;

    await tx.question.update({
      where: { id },
      data: updateData,
    });

    if (data.options !== undefined) {
      await tx.questionOption.deleteMany({
        where: {
          questionId: id,
        },
      });

      await tx.questionOption.createMany({
        data: data.options.map((option, index) => ({
          questionId: id,
          optionText: option.optionText,
          isCorrect: option.isCorrect,
          orderIndex: index + 1,
        })),
      });
    }

    return getQuestionById(id, tx);
  });
}

async function deleteQuestion(id) {
  const usageCount = await prisma.quizQuestionMap.count({
    where: {
      questionId: id,
    },
  });

  if (usageCount > 0) {
    throw new Error("Question is being used by one or more quizzes");
  }

  return prisma.question.delete({
    where: {
      id,
    },
  });
}

async function createQuestionsBulk(questionsList, userId) {
  const existingKeys = await loadExistingDuplicateKeys(prisma);
  return prisma.$transaction(async (tx) => {
    const createdIds = [];
    let skippedCount = 0;

    for (const qData of questionsList) {
      const key = getDuplicateKey(qData);
      if (key && existingKeys.has(key)) {
        skippedCount += 1;
        continue;
      }

      const question = await tx.question.create({
        data: {
          tags: { connect: tagLinks(qData.tagIds) },
          questionText: qData.questionText.trim(),
          questionType: qData.questionType || "SINGLE_CORRECT",
          mediaUrl: qData.mediaUrl?.trim() || null,
          customTimer:
            qData.customTimer !== undefined &&
            qData.customTimer !== null &&
            !isNaN(Number(qData.customTimer)) &&
            Number(qData.customTimer) > 0
              ? parseInt(qData.customTimer, 10)
              : null,
          createdById: userId,
        },
      });

      if (Array.isArray(qData.options) && qData.options.length > 0) {
        await tx.questionOption.createMany({
          data: qData.options.map((option, index) => ({
            questionId: question.id,
            optionText: option.optionText.trim(),
            isCorrect: Boolean(option.isCorrect),
            orderIndex:
              option.orderIndex !== undefined ? option.orderIndex : index + 1,
          })),
        });
      }

      if (key) existingKeys.add(key);
      createdIds.push(question.id);
    }

    if (createdIds.length === 0) {
      return { created: [], skippedCount };
    }

    // Prisma does not guarantee the order of an IN query.
    const questions = await tx.question.findMany({
      where: { id: { in: createdIds } },
      include: questionInclude,
    });
    const byId = new Map(questions.map((question) => [question.id, question]));
       return {
      created: createdIds.map((id) => byId.get(id)),
      skippedCount,
    };
  }, { maxWait: 10000, timeout: 60000 });
}

module.exports = {
  createQuestion,
  createQuestionsBulk,
  getQuestions,
  getQuestionById,
  updateQuestion,
  deleteQuestion,
};
