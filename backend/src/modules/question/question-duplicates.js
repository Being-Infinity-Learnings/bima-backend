function normalizeText(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Builds a unique key for duplicate detection.
 * - Matches on: questionType + normalized questionText + sorted normalized options + mediaUrl.
 * - Ignores: timer, tags, option order, casing, extra spaces, and isCorrect.
 * - Returns null when a new imageBase64 is present (cannot safely compare to existing S3 URLs,
 *   so "Guess the movie" style questions with new images are allowed).
 */
function getDuplicateKey(q) {
  if (q.imageBase64) return null;

  const type = q.questionType || "SINGLE_CORRECT";
  const text = normalizeText(q.questionText);
  const options = Array.isArray(q.options)
    ? q.options
        .map((o) => normalizeText(o.optionText))
        .filter(Boolean)
        .sort()
    : [];
  const mediaUrl = typeof q.mediaUrl === "string" ? q.mediaUrl.trim() : "";

  return JSON.stringify({ type, text, options, mediaUrl });
}

function createDuplicateError(message) {
  const error = new Error(message);
  error.statusCode = 409;
  return error;
}

/**
 * Loads existing questions (optionally excluding one ID during edit)
 * and returns a Set of their duplicate keys.
 */
async function loadExistingDuplicateKeys(tx, excludeId) {
  const existing = await tx.question.findMany({
    where: excludeId ? { id: { not: excludeId } } : undefined,
    select: {
      questionType: true,
      questionText: true,
      mediaUrl: true,
      options: {
        select: { optionText: true },
      },
    },
  });

  const keys = new Set();
  for (const row of existing) {
    const key = getDuplicateKey(row);
    if (key) keys.add(key);
  }
  return keys;
}

module.exports = {
  normalizeText,
  getDuplicateKey,
  createDuplicateError,
  loadExistingDuplicateKeys,
};