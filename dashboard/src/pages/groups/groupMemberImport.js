import { CsvError, parse } from "csv-parse/browser/esm/sync";
import * as XLSX from "xlsx";

export const MAX_GROUP_UPLOAD_BYTES = 1024 * 1024;
const MAX_ROWS = 2000;
const MAX_CSV_RECORDS = 5000;
const MAX_CSV_COLUMNS = 100;
const MAX_EXCEL_CELL_LENGTH = 32767;
const IDENTIFIER_HEADERS = ["email", "phone"];
const CSV_OPTIONS = {
  record_delimiter: ["\r\n", "\n", "\r"],
  relax_column_count: true,
};
const SAMPLE_CSV = [
  "email,phone",
  "student1@example.com,9876500001",
  "student2@example.com,",
  ",+919876500003",
].join("\r\n");

function legacyFile(values) {
  const rows = values
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value, index) => {
      assertExportableCells([value], index + 1);
      const [email, phone] = value.includes("@") ? [value, ""] : ["", value];
      return { rowNumber: index + 1, email, phone, cells: [email, phone] };
    });
  return { headers: IDENTIFIER_HEADERS, rows };
}

function looksLikeIdentifier(value) {
  const text = value.trim();
  return /^[^\s@]+@[^\s@]+$/.test(text) || /^\+?[\d() -]{8,}$/.test(text);
}

function assertExportableCells(cells, rowNumber) {
  if (cells.some((cell) => cell.length > MAX_EXCEL_CELL_LENGTH)) {
    throw new Error(
      `Shorten the text in record ${rowNumber}. The Excel report supports up to 32,767 characters per cell.`,
    );
  }
}

function detectHeaderDelimiter(text) {
  const start = text.replace(/^(?:[ \t]*(?:\r\n|\n|\r))+/, "");
  let best;
  let matches = 0;
  for (const delimiter of [",", ";"]) {
    try {
      const [header = []] = parse(start, { ...CSV_OPTIONS, delimiter, to: 1 });
      const lookupColumns = header.filter((name) =>
        IDENTIFIER_HEADERS.includes(name.trim().toLowerCase()),
      ).length;
      if (lookupColumns > matches) {
        best = delimiter;
        matches = lookupColumns;
      }
    } catch (error) {
      if (!(error instanceof CsvError)) throw error;
      // A valid quoted header can fail when read with the other delimiter.
    }
  }
  return best;
}

function readCsvRecords(text, delimiter) {
  const rows = [];
  try {
    parse(text, {
      ...CSV_OPTIONS,
      delimiter,
      on_record(cells, { records: rowNumber }) {
        if (rowNumber > MAX_CSV_RECORDS || cells.length > MAX_CSV_COLUMNS) {
          throw new Error(
            "The CSV has too many records or columns. Remove unused rows and columns and try again.",
          );
        }
        assertExportableCells(cells, rowNumber);
        if (cells.some((cell) => cell.trim())) rows.push({ rowNumber, cells });
        return null;
      },
    });
  } catch (error) {
    if (!(error instanceof CsvError)) throw error;
    throw new Error(
      `Malformed CSV near line ${error.lines ?? 1}. Check the quotes and try again.`,
    );
  }
  return rows;
}

function csvFile(text, identifierList) {
  const delimiter = detectHeaderDelimiter(text);
  if (!delimiter) {
    const records = readCsvRecords(text, [",", ";"]);
    const firstValues = records[0]?.cells.filter((cell) => cell.trim()) ?? [];
    if (
      !identifierList &&
      firstValues.length &&
      !firstValues.every(looksLikeIdentifier)
    ) {
      throw new Error(
        'The CSV header must contain "email" or "phone". For a file without headers, select Identifier list.',
      );
    }
    return legacyFile(records.flatMap(({ cells }) => cells));
  }
  if (identifierList) {
    throw new Error(
      "This file has CSV headers. Turn off Identifier list to import by row.",
    );
  }

  const [header, ...data] = readCsvRecords(text, delimiter);
  const names = header.cells.map((cell) => cell.trim().toLowerCase());
  const [emailIndex, phoneIndex] = IDENTIFIER_HEADERS.map((name) =>
    names.indexOf(name),
  );
  if (
    IDENTIFIER_HEADERS.some(
      (name) => names.indexOf(name) !== names.lastIndexOf(name),
    )
  ) {
    throw new Error(
      'Use each of the "email" and "phone" headers at most once.',
    );
  }

  const width = data.reduce(
    (max, { cells }) => Math.max(max, cells.length),
    header.cells.length,
  );
  const pad = (cells) =>
    Array.from({ length: width }, (_, index) => cells[index] ?? "");
  return {
    headers: pad(header.cells),
    rows: data.map(({ rowNumber, cells }) => ({
      rowNumber,
      cells: pad(cells),
      email: cells[emailIndex]?.trim() ?? "",
      phone: cells[phoneIndex]?.trim() ?? "",
    })),
  };
}

export function parseGroupMemberFile(source, fileName, identifierList = false) {
  if (new Blob([source]).size > MAX_GROUP_UPLOAD_BYTES) {
    throw new Error("The file must be 1 MB or smaller.");
  }
  const text = source.replace(/^\uFEFF/, "");
  const extension = fileName.split(".").pop().toLowerCase();
  let file;
  if (extension === "csv") {
    file = csvFile(text, identifierList);
  } else if (extension === "txt") {
    file = legacyFile(text.split(/[\r\n,;]+/));
  } else {
    throw new Error("Choose a CSV or TXT file.");
  }
  if (!file.rows.length)
    throw new Error("The file has no data rows to import.");
  if (file.rows.length > MAX_ROWS)
    throw new Error(`Upload at most ${MAX_ROWS} rows at a time.`);
  return file;
}

export function downloadGroupMemberTemplate() {
  const url = URL.createObjectURL(
    new Blob([SAMPLE_CSV], { type: "text/csv;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "bima_group_members_sample.csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function getFailedGroupMemberRows(file, results) {
  const failures = new Map(
    results
      .filter(({ status }) => status === "failed")
      .map(({ rowNumber, reason }) => [rowNumber, reason]),
  );
  return file.rows
    .filter(({ rowNumber }) => failures.has(rowNumber))
    .map((row) => ({
      ...row,
      reason: failures.get(row.rowNumber),
    }));
}

export function createGroupMemberFailureWorkbook(headers, failedRows) {
  const sheet = XLSX.utils.aoa_to_sheet([
    [...headers, "Import record", "Failure reason"],
    ...failedRows.map(({ cells, rowNumber, reason }) => [
      ...cells,
      String(rowNumber),
      reason,
    ]),
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Failed rows");
  return workbook;
}

export function downloadGroupMemberFailures(headers, failedRows) {
  XLSX.writeFile(
    createGroupMemberFailureWorkbook(headers, failedRows),
    "bima_group_members_failed.xlsx",
  );
}
