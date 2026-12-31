import { questionTemplate } from "./questionTemplate.js";
import test from "node:test";
import assert from "node:assert/strict";
import * as XLSX from "xlsx";
import { hasSpreadsheetTags, parseAndValidateRow, importPayload } from "./bulkQuestions.js";

const tags = [{ id: "a", name: "dsa" }, { id: "b", name: "web-development" }];
const limits = { questionText: 120, optionText: 50 };
const row = { "Question Text": "Choose B", "Option A": "No", "Option B": "Yes", "Correct Option": "B" };

for (const bookType of ["csv", "xlsx", "xls"]) {
  test(bookType + " keeps tags specific to each row and skips unknown tags", () => {
    const book = XLSX.utils.book_new();
    const sheet = XLSX.utils.json_to_sheet([
      { ...row, Tags: "dsa, web-development" },
      { ...row, Tags: "missing" },
      row,
    ]);
    XLSX.utils.book_append_sheet(book, sheet, "Questions");
    const data = XLSX.write(book, { type: "array", bookType });
    const parsed = XLSX.read(data, { type: "array", sheets: 0 });
    const records = XLSX.utils.sheet_to_json(parsed.Sheets[parsed.SheetNames[0]], { defval: "" });
    assert.equal(hasSpreadsheetTags(records), true);
    const rows = records.map((r, i) => parseAndValidateRow(r, i + 2, tags, limits));
    assert.deepEqual(rows[1].errors, ["Unknown tag: missing"]);
    const payload = importPayload(rows);
    assert.deepEqual(payload.map(q => q.tagIds), [["a", "b"], []]);
    assert.equal(payload[0].options[1].isCorrect, true);
  });
}

test("files without a Tags column still import", () => {
  assert.equal(hasSpreadsheetTags([row]), false);
  const parsed = parseAndValidateRow(row, 2, [], limits);
  assert.deepEqual(importPayload([parsed])[0].tagIds, []);
});

for (const format of ["csv", "xlsx"]) {
  test(format + " template demonstrates single, multiple and blank tags", () => {
    const book = questionTemplate(tags);
    const sheet = book.Sheets[book.SheetNames[0]];
    const data = format === "csv"
      ? XLSX.utils.sheet_to_csv(sheet)
      : XLSX.write(book, { type: "array", bookType: "xlsx" });
    const loaded = XLSX.read(data, { type: format === "csv" ? "string" : "array" });
    if (format === "xlsx") assert.ok(loaded.Sheets["Tag guide"]);
    const rows = XLSX.utils.sheet_to_json(loaded.Sheets[loaded.SheetNames[0]], { defval: "" });
    assert.deepEqual(Object.keys(rows[0]).slice(-2), ["Tags", "Image URL"]);
    const parsed = rows.map((row, i) => parseAndValidateRow(row, i + 2, tags, limits));
    assert.deepEqual(importPayload(parsed).map(q => q.tagIds), [["a"], ["a", "b"], ["b"], []]);
  });
}

test("templates never assign unavailable tags", () => {
  for (const available of [[], tags.slice(0, 1)]) {
    const book = questionTemplate(available);
    const rows = XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]]);
    assert.ok(rows.every(row => parseAndValidateRow(row, 2, available, limits).isValid));
  }
});
