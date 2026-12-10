import { useMemo, useRef, useState } from "react";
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
  const fileInputRef = useRef(null);

  const { parsed, validationError } = useMemo(() => {
    if (!file) return {};
    try {
      return {
        parsed: parseGroupMemberFile(file.text, file.name, identifierList),
      };
    } catch (err) {
      return { validationError: err.message };
    }
  }, [file, identifierList]);

  async function handleFileSelect(event) {
    const selected = event.target.files?.[0];
    event.target.value = "";
    if (!selected) return;

    setFile(null);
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
      const failedRows = getFailedGroupMemberRows(parsed, result.results);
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
          {reading
            ? "Reading file…"
            : file
              ? "Choose another file"
              : "Choose file"}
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
              setResult(null);
              setError("");
              setRefreshFailed(false);
            }}
          />
          Identifier list without headers
        </label>
      )}

      {file && (
        <div
          role="status"
          style={{
            color: T.textSecondary,
            fontSize: 12,
            overflowWrap: "anywhere",
          }}
        >
          <strong style={{ color: T.textPrimary }}>{file.name}</strong>
          {parsed && (
            <span>
              {" · "}
              {parsed.rows.length}{" "}
              {parsed.rows.length === 1 ? "record" : "records"} ready to import
            </span>
          )}
        </div>
      )}

      {(error || validationError) && (
        <div
          role="alert"
          style={{
            ...noticeStyle,
            background: T.danger.bg,
            color: T.danger.text,
          }}
        >
          {error || validationError}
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
          {result.failed > 0 && (
            <div>
              <Button variant="secondary" onClick={handleFailureDownload}>
                Download failed rows (.xlsx)
              </Button>
            </div>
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
