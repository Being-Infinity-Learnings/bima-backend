import { questionTemplate } from "./questionTemplate.js";
import { useEffect, useMemo, useRef, useState } from "react";
import * as XLSX from "xlsx";
import { Upload, Download, FileSpreadsheet, X, Check, AlertCircle, Clock, Image as ImageIcon } from "lucide-react";
import { Modal, Spinner } from "../../components/ui/index.jsx";
import APP_CONFIG from "../../config/app.config.js";
import { questionApi } from "../../services/api.service.js";
import { useTags } from "./QuestionTags.jsx";
import { readQuestionRows, hasSpreadsheetTags, parseAndValidateRow, markDuplicates, importPayload } from "./bulkQuestions.js";
import "./BulkUploadQuestionsModal.css";

const LIMITS = APP_CONFIG.quiz?.limits ?? {
  questionText: 120,
  optionText: 50,
};

// ─── Template Generation & Download ──────────────────────────────────────────

export function downloadQuestionsTemplate(format = "xlsx", tags = []) {
  const workbook = questionTemplate(tags);
  const worksheet = workbook.Sheets[workbook.SheetNames[0]];
  if (format === "csv") {
    const csvContent = XLSX.utils.sheet_to_csv(worksheet);
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.setAttribute("download", "bima_quiz_questions_template.csv");
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  } else {
    XLSX.writeFile(workbook, "bima_quiz_questions_template.xlsx");
  }
}

function PreviewRow({ row, tagNames }) {
  const [expanded, setExpanded] = useState(false);
  const names = row.tagIds.map(id => tagNames.get(id));
  return (
    <li className="bulk-row" data-invalid={!row.isValid}>
      <span className="bulk-index">{row.rowNumber}</span>
      <div className="bulk-content">
        <div className="bulk-line">
          <strong>{row.questionText || "Missing question text"}</strong>
          {row.customTimer && <span><Clock size={13} /> {row.customTimer}s</span>}
          {row.mediaUrl && <span title={row.mediaUrl}><ImageIcon size={14} /> Image</span>}
        </div>
        <div className="bulk-options">
          {[row.optA, row.optB, row.optC, row.optD].map((text, i) => {
            const letter = "ABCD"[i];
            const correct = row.correctOptionLetter === letter;
            return text && (
              <span key={letter} data-correct={correct}>
                {letter}. {text} {correct && <Check size={13} aria-label="Correct answer" />}
              </span>
            );
          })}
        </div>
        <div className="bulk-labels">
          {!names.length && <small>No tags</small>}
          {(expanded ? names : names.slice(0, 3)).map(name => <span key={name}>{name}</span>)}
          {names.length > 3 && (
            <button type="button" className="tag-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? "Less" : `+${names.length - 3} more`}
            </button>
          )}
        </div>
        {row.errors.map((error, i) => <p key={i} className="tag-error">{error}</p>)}
      </div>
      {row.isValid ? <Check size={17} color="#86efac" aria-label="Valid" /> :
        <AlertCircle size={17} color="#fda4af" aria-label="Invalid" />}
    </li>
  );
}

export default function BulkUploadQuestionsModal({ open, ...props }) {
  return open ? <BulkImport {...props} /> : null;
}

function BulkImport({ onClose, onSuccess }) {
  const input = useRef(null);
  const source = useTags();
  const [fileName, setFileName] = useState("");
  const [data, setData] = useState([]);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [errorsOnly, setErrorsOnly] = useState(false);
  const needsTags = useMemo(() => hasSpreadsheetTags(data), [data]);
  const ready = !needsTags || Boolean(source.tags);
  const tagNames = useMemo(() => new Map(source.tags?.map(t => [t.id, t.name])), [source.tags]);
  const [existingQuestions, setExistingQuestions] = useState([]);

  useEffect(() => {
    let active = true;
    questionApi
      .getAll()
      .then((questions) => {
        if (active) setExistingQuestions(Array.isArray(questions) ? questions : []);
      })
      .catch(() => {
        if (active) setExistingQuestions([]);
      });
    return () => {
      active = false;
    };
  }, []);

  const rows = useMemo(() => {
    const parsed = data.map((row, i) =>
      parseAndValidateRow(row, (row.__rowNum__ ?? i + 1) + 1, source.tags ?? [], LIMITS)
    );
    return markDuplicates(parsed, existingQuestions);
  }, [data, source.tags, existingQuestions]);
  const invalid = rows.filter(row => !row.isValid);
  const validCount = rows.length - invalid.length;
  const busy = reading || saving;

  function clearFile() {
    setFileName("");
    setData([]);
    setErrorsOnly(false);
    setError("");
  }

  async function readFile(file) {
    if (!file || busy) return;
    clearFile();
    if (!/\.(csv|xlsx?)$/i.test(file.name)) {
      setError("Choose a CSV, XLS or XLSX file.");
      return;
    }
    setReading(true);
    try {
      const records = readQuestionRows(await file.arrayBuffer());
      if (!records.length) throw new Error("The first sheet has no questions.");
      if (records.length > 500) throw new Error("Split this file into batches of up to 500 questions.");
      setFileName(file.name);
      setData(records);
    } catch (err) {
      setError(err.message || "Could not read this file. Check the template and try again.");
    } finally {
      setReading(false);
    }
  }

  async function submit() {
    if (busy || !validCount || !ready) return;
    setSaving(true);
    setError("");
    try {
      const created = await questionApi.bulkCreate(importPayload(rows));
      onSuccess?.(created);
      onClose();
    } catch (err) {
      setError(err.message || "Could not import questions.");
      setSaving(false);
    }
  }

  return (
    <Modal open title="Bulk upload questions" width={820} onClose={() => !saving && onClose()}>
      <div className="question-tags bulk-import">
        {!fileName && (
          <>
            <div className="bulk-line bulk-templates">
              <div>
                <strong>Download a sample template</strong>
                <p className="tag-muted">Replace the sample rows. Keep the column headers.</p>
              </div>
              <div className="tag-row">
                {["xlsx", "csv"].map(format => (
                  <button key={format} className={format === "xlsx" ? "tag-primary" : ""}
                    disabled={!source.tags && !source.failed}
                    onClick={() => downloadQuestionsTemplate(format, source.tags ?? [])}>
                    <Download size={15} /> {format === "xlsx" ? "Excel" : "CSV"}
                  </button>
                ))}
              </div>
            </div>
            <div className="bulk-guide">
              <strong>Required columns</strong>
              <ul>
                {["Question Text", "Option A", "Option B", "Correct Option"].map(field =>
                  <li key={field}>{field}</li>
                )}
              </ul>
              <p>Enter one correct option letter (A–D). Use up to {LIMITS.questionText} characters per question and {LIMITS.optionText} per option.</p>
              <details>
                <summary>Optional columns and tag format</summary>
                <p>Option C, Option D, Timer (seconds), Tags and Image URL.</p>
                <p>Use existing tags in each question’s Tags cell, e.g. <code>dsa,web-development</code>.
                  Leave it blank for no tags. The Excel Tag guide lists available names.</p>
                <p>Use lowercase letters, digits and single hyphens. In raw CSV, quote multiple tags as <code>"dsa,web-development"</code>.</p>
              </details>
            </div>
          </>
        )}
        <input hidden type="file" ref={input} accept=".csv,.xlsx,.xls"
          onChange={e => { readFile(e.target.files[0]); e.target.value = ""; }} />
        {fileName ? (
          <div className="bulk-line bulk-file">
            <FileSpreadsheet size={20} /><strong>{fileName}</strong>
            <button disabled={busy} className="tag-link" onClick={() => input.current.click()}>Replace</button>
            <button disabled={busy} aria-label="Remove file" onClick={clearFile}><X size={15} /></button>
          </div>
        ) : (
          <button className="bulk-drop" disabled={busy} data-dragging={dragging}
            onClick={() => input.current.click()}
            onDragOver={e => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={e => { e.preventDefault(); setDragging(false); readFile(e.dataTransfer.files[0]); }}>
            {reading ? <Spinner /> : <Upload size={23} />}
            <strong>{reading ? "Reading file…" : "Drop your file here or browse files"}</strong>
            <span className="tag-muted">CSV, XLSX or XLS · Up to 500 questions · First sheet only</span>
          </button>
        )}
        {!ready && (source.failed ? (
          <div className="tag-row tag-error" role="alert">
            Couldn’t validate the tags in this file.
            <button type="button" className="tag-link" onClick={source.retry}>Retry</button>
          </div>
        ) : <p role="status">Checking tags…</p>)}
        {!!rows.length && ready && (
          <div className="bulk-review">
            <div className="bulk-line">
              <strong>Preview</strong>
              <span role="status">{validCount} ready · {invalid.length} skipped</span>
              {!!invalid.length && (
                <label><input type="checkbox" checked={errorsOnly} onChange={e => setErrorsOnly(e.target.checked)} /> Errors only</label>
              )}
            </div>
            <ol className="bulk-rows" key={String(errorsOnly)} aria-label="Spreadsheet rows">
              {(errorsOnly ? invalid : rows).map(row => (
                <PreviewRow key={row.rowNumber} row={row} tagNames={tagNames} />
              ))}
            </ol>
          </div>
        )}
        {error && <p role="alert" className="tag-error">{error}</p>}
        {fileName && <div className="bulk-line bulk-footer">
          {!!invalid.length && ready && <span className="tag-error">Rows with errors will be skipped.</span>}
          <button disabled={saving} onClick={onClose}>Cancel</button>
          <button className="tag-primary" disabled={busy || !validCount || !ready} onClick={submit}>
            {saving ? <Spinner size={15} /> : <Upload size={15} />}
            {saving ? "Importing…" : ready && validCount ? `Import ${validCount} question${validCount === 1 ? "" : "s"}` : "Import questions"}
          </button>
        </div>}
      </div>
    </Modal>
  );
}
