import assert from "node:assert/strict";
import { test } from "node:test";
import * as XLSX from "xlsx";
import {
  createGroupMemberFailureWorkbook,
  getFailedGroupMemberRows,
  parseGroupMemberFile,
} from "./groupMemberImport.js";

test("CSV keeps source records, optional identifiers, and untouched metadata", () => {
  const file = parseGroupMemberFile(
    "\uFEFF Email ,PHONE,mentorpick-username,Notes\r\n" +
      ' Person@Example.com ,9876500001,"HelLo, World","First\nSecond"\r\n' +
      "\r\n,+919876500003,00123,=1+1\r\n" +
      "other@example.com,,MixedCase,\r\n" +
      ",,missing-id,\r\n",
    "members.CSV",
  );

  assert.deepEqual(file.headers, [
    " Email ",
    "PHONE",
    "mentorpick-username",
    "Notes",
  ]);
  assert.deepEqual(
    file.rows.map(({ rowNumber }) => rowNumber),
    [2, 4, 5, 6],
  );
  assert.equal(file.rows[0].email, "Person@Example.com");
  assert.deepEqual(file.rows[0].cells, [
    " Person@Example.com ",
    "9876500001",
    "HelLo, World",
    "First\nSecond",
  ]);
  assert.deepEqual(file.rows[1].cells, ["", "+919876500003", "00123", "=1+1"]);
  assert.equal(file.rows[2].phone, "");
  assert.equal(file.rows[3].email, "");

  const failed = getFailedGroupMemberRows(file, [
    { rowNumber: 2, status: "added" },
    { rowNumber: 4, status: "failed", reason: "No registered user" },
    { rowNumber: 5, status: "skipped" },
  ]);
  const workbook = createGroupMemberFailureWorkbook(file.headers, failed);
  const buffer = XLSX.write(workbook, { type: "array", bookType: "xlsx" });
  const report = XLSX.read(buffer, { type: "array" }).Sheets["Failed rows"];

  assert.deepEqual(
    XLSX.utils.sheet_to_json(report, { header: 1, defval: "" }),
    [
      [...file.headers, "Import record", "Failure reason"],
      ["", "+919876500003", "00123", "=1+1", "4", "No registered user"],
    ],
  );
  assert.equal(report.D2.t, "s");
  assert.equal(report.D2.f, undefined);
});

test("keeps supporting plain-text and headerless identifier lists", () => {
  const entries =
    "first@example.com; +919876500001,third@example.com\n9876500002";
  for (const extension of ["csv", "txt"]) {
    const file = parseGroupMemberFile(entries, `members.${extension}`);
    assert.deepEqual(file.headers, ["email", "phone"]);
    assert.deepEqual(
      file.rows.map(({ cells }) => cells),
      [
        ["first@example.com", ""],
        ["", "+919876500001"],
        ["third@example.com", ""],
        ["", "9876500002"],
      ],
    );
  }
  assert.equal(
    parseGroupMemberFile("phone;nickname\n9876500002;Prefix", "members.csv")
      .rows[0].phone,
    "9876500002",
  );
});

test("rejects empty files, bad lookup headers, unsupported files, and oversized batches", () => {
  assert.throws(
    () => parseGroupMemberFile("email,phone\n,\n", "members.csv"),
    /no data rows/,
  );
  assert.throws(
    () => parseGroupMemberFile("name,username\nName,Member", "members.csv"),
    /header must contain/,
  );
  assert.throws(
    () =>
      parseGroupMemberFile(
        "Email,email\na@example.com,a@example.com",
        "members.csv",
      ),
    /at most once/,
  );
  assert.throws(
    () => parseGroupMemberFile("email\na@example.com", "members.xls"),
    /CSV or TXT/,
  );
  assert.throws(
    () => parseGroupMemberFile("a".repeat(1024 * 1024 + 1), "members.txt"),
    /1 MB/,
  );
  assert.throws(
    () => parseGroupMemberFile("a@example.com\n".repeat(2001), "members.txt"),
    /2000 rows/,
  );
});

test("rejects malformed quotes before submitting any records", () => {
  for (const malformed of [
    'email,note\nmember@example.com,"unfinished\nother@example.com,next',
    'email,note\nmember@example.com,"note" trailing\nother@example.com,next',
    'email,note\nmember@example.com,unexpected " quote\nother@example.com,next',
  ]) {
    assert.throws(
      () => parseGroupMemberFile(malformed, "members.csv"),
      /Malformed CSV near line/,
    );
  }
});

test("keeps metadata column positions and rejects cells the failure workbook cannot store", () => {
  const maxLength = "a".repeat(32767);
  const file = parseGroupMemberFile(
    `email,notes\nmember@example.com,${maxLength}\nother@example.com`,
    "members.csv",
  );
  assert.deepEqual(file.rows[1].cells, ["other@example.com", ""]);
  const workbook = createGroupMemberFailureWorkbook(file.headers, [
    { ...file.rows[0], reason: "Fixture" },
  ]);
  assert.doesNotThrow(() =>
    XLSX.write(workbook, { type: "array", bookType: "xlsx" }),
  );
  assert.throws(
    () =>
      parseGroupMemberFile(
        `email,notes\nmember@example.com,${maxLength}b`,
        "members.csv",
      ),
    /record 2.*32,767/,
  );
});

test("explicit identifier-list mode accepts a bad first entry without dropping later entries", () => {
  const file = parseGroupMemberFile(
    'invalid first entry\n"Member@example.com"; +919876500001',
    "members.csv",
    true,
  );
  assert.deepEqual(
    file.rows.map(({ cells }) => cells),
    [
      ["", "invalid first entry"],
      ["Member@example.com", ""],
      ["", "+919876500001"],
    ],
  );
  assert.throws(
    () =>
      parseGroupMemberFile(
        "email,notes\nmember@example.com,other@example.com",
        "members.csv",
        true,
      ),
    /Turn off Identifier list/,
  );
});
