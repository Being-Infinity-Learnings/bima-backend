import * as XLSX from "xlsx";
import { parseTags } from "./questionTags.js";

export function readQuestionRows(data) {
  // Keep CSV fields as text until each column is validated.
  const workbook = XLSX.read(data, { type: "array", sheets: 0, raw: true });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  return sheet ? XLSX.utils.sheet_to_json(sheet, { defval: "" }) : [];
}

function getFieldValue(rawRow, aliases) {
  for (const alias of aliases) {
    for (const key of Object.keys(rawRow)) {
      if (key.trim().toLowerCase() === alias.toLowerCase()) {
        const val = rawRow[key];
        return val != null ? String(val).trim() : "";
      }
    }
  }
  return "";
}

export function hasSpreadsheetTags(rows) {
  return rows.some(row => Boolean(getFieldValue(row, ["tags"])));
}

export function parseAndValidateRow(rawRow, rowNumber, tags, limits) {
  const errors = [];
  const tagIds = parseTags(getFieldValue(rawRow, ["tags"]), tags, errors);

  const questionText = getFieldValue(rawRow, [
    "question text",
    "question",
    "questiontext",
    "question_text",
  ]);

  const optA = getFieldValue(rawRow, ["option a", "option 1", "optiona", "option1", "a"]);
  const optB = getFieldValue(rawRow, ["option b", "option 2", "optionb", "option2", "b"]);
  const optC = getFieldValue(rawRow, ["option c", "option 3", "optionc", "option3", "c"]);
  const optD = getFieldValue(rawRow, ["option d", "option 4", "optiond", "option4", "d"]);

  const correctRaw = getFieldValue(rawRow, [
    "correct option",
    "correct answer",
    "correctoption",
    "correct_option",
    "answer",
    "correct",
  ]);

  const timerRaw = getFieldValue(rawRow, [
    "timer (seconds)",
    "timer",
    "timer seconds",
    "custom timer",
    "customtimer",
    "timer_seconds",
  ]);

  const imageUrl = getFieldValue(rawRow, [
    "image url",
    "media url",
    "imageurl",
    "mediaurl",
    "image",
    "image_url",
  ]);

  // 1. Question Text validation
  if (!questionText) {
    errors.push("Question text is required");
  } else if (questionText.length > limits.questionText) {
    errors.push(`Question text exceeds ${limits.questionText} characters (current: ${questionText.length})`);
  }

  // 2. Options validation (Option A and B are mandatory)
  if (!optA) {
    errors.push("Option A is required");
  } else if (optA.length > limits.optionText) {
    errors.push(`Option A exceeds ${limits.optionText} characters`);
  }

  if (!optB) {
    errors.push("Option B is required");
  } else if (optB.length > limits.optionText) {
    errors.push(`Option B exceeds ${limits.optionText} characters`);
  }

  if (optC && optC.length > limits.optionText) {
    errors.push(`Option C exceeds ${limits.optionText} characters`);
  }

  if (optD && optD.length > limits.optionText) {
    errors.push(`Option D exceeds ${limits.optionText} characters`);
  }

  // 3. Correct Option validation (Single correct answer strictly enforced)
  let correctIndex = -1;
  const rawClean = correctRaw.trim().toUpperCase();

  if (!rawClean) {
    errors.push("Correct option is required (specify A, B, C, or D)");
  } else {
    // Check if multiple answers were provided (e.g. "A, B" or "A/B")
    if (
      rawClean.includes(",") ||
      rawClean.includes(";") ||
      rawClean.includes("/") ||
      rawClean.includes("&") ||
      (rawClean.length > 1 && /^[ABCD1-4]{2,}$/.test(rawClean))
    ) {
      errors.push(`Multiple correct answers detected (${correctRaw}). Currently, only single-correct questions are supported.`);
    } else {
      // Map letter or number
      if (rawClean === "A" || rawClean === "1" || rawClean === "OPTION A" || rawClean === "OPTION 1") {
        correctIndex = 0;
      } else if (rawClean === "B" || rawClean === "2" || rawClean === "OPTION B" || rawClean === "OPTION 2") {
        correctIndex = 1;
      } else if (rawClean === "C" || rawClean === "3" || rawClean === "OPTION C" || rawClean === "OPTION 3") {
        correctIndex = 2;
      } else if (rawClean === "D" || rawClean === "4" || rawClean === "OPTION D" || rawClean === "OPTION 4") {
        correctIndex = 3;
      } else {
        // Check if value matches exact option text
        const lowerRaw = correctRaw.trim().toLowerCase();
        if (optA && lowerRaw === optA.toLowerCase()) correctIndex = 0;
        else if (optB && lowerRaw === optB.toLowerCase()) correctIndex = 1;
        else if (optC && lowerRaw === optC.toLowerCase()) correctIndex = 2;
        else if (optD && lowerRaw === optD.toLowerCase()) correctIndex = 3;
      }

      if (correctIndex === -1) {
        errors.push(`Invalid correct option "${correctRaw}". Must be A, B, C, or D.`);
      } else if (correctIndex === 2 && !optC) {
        errors.push("Correct option is set to C, but Option C is empty");
      } else if (correctIndex === 3 && !optD) {
        errors.push("Correct option is set to D, but Option D is empty");
      }
    }
  }

  // 4. Timer validation (Optional, but must be > 0)
  let parsedTimer = null;
  if (timerRaw) {
    const num = Number(timerRaw);
    if (!Number.isInteger(num) || num <= 0) {
      errors.push("Timer must be a positive number of seconds (e.g. 30)");
    } else {
      parsedTimer = num;
    }
  }

  // Build options array
  const options = [];
  if (optA) options.push({ optionText: optA, isCorrect: correctIndex === 0 });
  if (optB) options.push({ optionText: optB, isCorrect: correctIndex === 1 });
  if (optC) options.push({ optionText: optC, isCorrect: correctIndex === 2 });
  if (optD) options.push({ optionText: optD, isCorrect: correctIndex === 3 });

  return {
    rowNumber,
    tagIds,
    isValid: errors.length === 0,
    errors,
    questionText,
    questionType: "SINGLE_CORRECT",
    options,
    optA,
    optB,
    optC,
    optD,
    correctOptionLetter:
      correctIndex >= 0 ? ["A", "B", "C", "D"][correctIndex] : (correctRaw || "-"),
    customTimer: parsedTimer,
    mediaUrl: imageUrl || null,
  };
}

export function importPayload(rows) {
  return rows.filter(row => row.isValid).map(({ questionText, questionType, tagIds, customTimer, mediaUrl, options }) => ({
    questionText, questionType, tagIds, customTimer, mediaUrl,
    options: options.map((option, index) => ({ ...option, orderIndex: index + 1 })),
  }));
}

function normalizeText(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function getDuplicateKey(q) {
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

export function markDuplicates(rows, existingQuestions = []) {
  const existingKeys = new Set();
  for (const q of existingQuestions) {
    const key = getDuplicateKey(q);
    if (key) existingKeys.add(key);
  }

  // Only valid rows go into seenInFile, so an invalid row won't block a valid copy below it.
  const seenInFile = new Map();

  return rows.map((row) => {
    if (!row.isValid) return row;

    const key = getDuplicateKey(row);
    if (!key) return row;

    if (existingKeys.has(key)) {
      return {
        ...row,
        isValid: false,
        errors: [...row.errors, "Already exists in the Question Bank"],
      };
    }

    if (seenInFile.has(key)) {
      return {
        ...row,
        isValid: false,
        errors: [
          ...row.errors,
          `Duplicate of row ${seenInFile.get(key)} in this file`,
        ],
      };
    }

    seenInFile.set(key, row.rowNumber);
    return row;
  });
}