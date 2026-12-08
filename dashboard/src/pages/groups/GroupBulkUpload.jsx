import { useEffect, useMemo, useRef, useState } from "react";
import { Button, Spinner } from "../../components/ui/index.jsx";
import APP_CONFIG from "../../config/app.config.js";
import { groupsApi } from "../../services/api.service.js";
import {
  downloadGroupMemberFailures,
  downloadGroupMemberTemplate,
  getFailedGroupMemberRows,
  MAX_GROUP_UPLOAD_BYTES,
  parseGroupMemberFile,
} from "./groupMemberImport.js";

const T = APP_CONFIG.theme;
const noticeStyle = { borderRadius: 8, padding: "10px 14px", fontSize: 13 };

export default function GroupBulkUpload({
  groupId,
  uploading,
  setUploading,
  refreshMembers,
}) {
  const [file, setFile] = useState(null);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [result, setResult] = useState(null);
  const [identifierList, setIdentifierList] = useState(false);
  const [lastPreview, setLastPreview] = useState(null);
  const fileInputRef = useRef(null);

  useEffect(() => {
    if (!file) return;
    const timeout = setTimeout(() => {
      try {
        const parsed = parseGroupMemberFile(
          file.text,
          file.name,
          identifierList,
        );
        setLastPreview({ file, identifierList, parsed });
      } catch (err) {
        setLastPreview({ file, identifierList, error: err.message });
      }
    }, 200);
    return () => clearTimeout(timeout);
  }, [file, identifierList]);

  const preview =
    lastPreview &&
    lastPreview.file === file &&
    lastPreview.identifierList === identifierList
      ? lastPreview
      : null;
  const parsed = preview?.parsed;
  const failedRows = useMemo(
    () =>
      result && parsed ? getFailedGroupMemberRows(parsed, result.results) : [],
    [result, parsed],
  );

  async function handleFileSelect(event) {
    const selected = event.target.files?.[0];
    event.target.value = "";
    if (!selected) return;

    setFile(null);
    setLastPreview(null);
    setIdentifierList(false);
    setResult(null);
    setError("");
    setRefreshFailed(false);
    if (selected.size > MAX_GROUP_UPLOAD_BYTES) {
      setError("The file must be 1 MB or smaller.");
      return;
    }

    setReading(true);
    try {
      setFile({ name: selected.name, text: await selected.text() });
    } catch {
      setError("Could not read the file. Try selecting it again.");
    } finally {
      setReading(false);
    }
  }

  async function submitFileUpload() {
    if (!parsed || uploading || reading) return;
    setUploading(true);
    setError("");
    setResult(null);
    setRefreshFailed(false);

    try {
      const rows = parsed.rows.map(({ rowNumber, email, phone }) => ({
        rowNumber,
        email,
        phone,
      }));
      const outcome = await groupsApi.bulkAssignByFile(groupId, rows);
      setResult(outcome);
      setRefreshFailed(!(await refreshMembers()));
    } catch (err) {
      setError(err.message || "Could not import users.");
    } finally {
      setUploading(false);
    }
  }

  function handleFailureDownload() {
    setError("");
    try {
      downloadGroupMemberFailures(parsed.headers, failedRows);
    } catch {
      setError(
        "Could not create the Excel report. Your import results are still available.",
      );
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div
        style={{
          ...noticeStyle,
          background: T.pageBg,
          color: T.textSecondary,
          lineHeight: 1.6,
        }}
      >
        Use a CSV with <strong>email</strong> and/or <strong>phone</strong>{" "}
        headers. Each row needs at least one. Extra columns are included in the
        failure report. Use a country code for international numbers. Bare
        10-digit numbers are treated as Indian numbers. Plain-text lists are
        also accepted.
      </div>

      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
        }}
      >
        <Button
          variant="secondary"
          onClick={() => fileInputRef.current?.click()}
          disabled={reading || uploading}
        >
          {reading ? "Reading file…" : "Choose file"}
        </Button>
        <Button variant="ghost" onClick={downloadGroupMemberTemplate}>
          Download sample CSV
        </Button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".csv,.txt,text/csv,text/plain"
          hidden
          disabled={reading || uploading}
          onChange={handleFileSelect}
        />
      </div>

      {file && /\.csv$/i.test(file.name) && (
        <label
          style={{
            color: T.textSecondary,
            fontSize: 12,
            display: "flex",
            alignItems: "center",
            gap: 8,
          }}
        >
          <input
            type="checkbox"
            checked={identifierList}
            disabled={uploading}
            onChange={(event) => {
              setIdentifierList(event.target.checked);
              setLastPreview(null);
              setResult(null);
              setError("");
              setRefreshFailed(false);
            }}
          />
          Identifier list without headers
        </label>
      )}

      {file && (
        <label style={{ color: T.textSecondary, fontSize: 12 }}>
          Preview and edit {file.name}
          <textarea
            value={file.text}
            onChange={(event) => {
              setFile({ ...file, text: event.target.value });
              setResult(null);
              setError("");
              setRefreshFailed(false);
            }}
            rows={6}
            maxLength={MAX_GROUP_UPLOAD_BYTES}
            disabled={uploading}
            spellCheck={false}
            style={{
              width: "100%",
              boxSizing: "border-box",
              margin: "6px 0 4px",
              padding: "10px 12px",
              borderRadius: 8,
              border: `1px solid ${T.cardBorder}`,
              background: T.pageBg,
              color: T.textPrimary,
              resize: "vertical",
            }}
          />
          {!preview && <span>Checking file…</span>}
          {parsed && (
            <span>
              {parsed.rows.length}{" "}
              {parsed.rows.length === 1 ? "record" : "records"} ready to check
            </span>
          )}
        </label>
      )}

      {(error || preview?.error) && (
        <div
          role="alert"
          style={{
            ...noticeStyle,
            background: T.danger.bg,
            color: T.danger.text,
          }}
        >
          {error || preview?.error}
        </div>
      )}

      {result && (
        <section
          aria-label="Import results"
          style={{ display: "grid", gap: 10 }}
        >
          <div
            role="status"
            style={{
              ...noticeStyle,
              background: result.failed ? T.warning.bg : T.success.bg,
              color: result.failed ? T.warning.text : T.success.text,
            }}
          >
            {result.added} added, {result.skipped} already in group,{" "}
            {result.duplicate} duplicate, {result.failed} failed.
          </div>
          {refreshFailed && (
            <div
              role="alert"
              style={{
                ...noticeStyle,
                background: T.warning.bg,
                color: T.warning.text,
              }}
            >
              The import completed. Reopen the group to refresh its member list.
            </div>
          )}
          {failedRows.length > 0 && (
            <>
              <h3 style={{ margin: 0, fontSize: 14, color: T.textPrimary }}>
                Failed records
              </h3>
              <ul
                style={{
                  maxHeight: 180,
                  overflowY: "auto",
                  margin: 0,
                  paddingLeft: 22,
                  color: T.textSecondary,
                  fontSize: 13,
                }}
              >
                {failedRows.map(({ rowNumber, email, phone, reason }) => (
                  <li
                    key={rowNumber}
                    style={{ marginBottom: 7, overflowWrap: "anywhere" }}
                  >
                    <strong>Record {rowNumber}</strong>{" "}
                    {email || phone
                      ? `· ${[email, phone].filter(Boolean).join(" · ")}`
                      : ""}
                    <br />
                    {reason}
                  </li>
                ))}
              </ul>
              <div>
                <Button variant="secondary" onClick={handleFailureDownload}>
                  Download failed rows (.xlsx)
                </Button>
              </div>
            </>
          )}
        </section>
      )}

      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <Button
          onClick={submitFileUpload}
          disabled={!parsed || reading || uploading}
        >
          {uploading ? (
            <>
              <Spinner size={14} color="#fff" /> Importing…
            </>
          ) : (
            "Import Users"
          )}
        </Button>
      </div>
    </div>
  );
}
