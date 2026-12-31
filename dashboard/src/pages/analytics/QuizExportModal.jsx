import { useState } from "react";
import { Download, FileSpreadsheet, GraduationCap, Phone } from "lucide-react";
import * as XLSX from "xlsx";
import { Button, Modal, Spinner } from "../../components/ui/index.jsx";
import APP_CONFIG from "../../config/app.config.js";
import { analyticsApi } from "../../services/api.service.js";
import "./QuizExportModal.css";

const T = APP_CONFIG.theme;

export default function QuizExportModal({ quiz, participants, onClose, leaderboardColumns, participantCount }) {
  const [includePhone, setIncludePhone] = useState(false);
  const [includeCollege, setIncludeCollege] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");

  async function exportParticipants() {
    setExporting(true);
    setError("");
    try {
      let entries;

      if (leaderboardColumns) {
        entries = participants;
      } else {
        // Fetch all participants independently of the current page.
        // Request phone numbers only when enabled.
        const response = await analyticsApi.getQuizAnalytics(quiz.id, {
          section: "all",
          includePhone,
        });
        entries = response?.data?.leaderboard;
        if (!Array.isArray(entries)) {
          throw new Error("Invalid participant export response.");
        }
        if (entries.length !== response.data.summary?.participantCount) {
          throw new Error("The complete participant list could not be loaded.");
        }
      }
      if (!Array.isArray(entries)) {
        throw new Error("Invalid participant export data.");
      }
      const columns = leaderboardColumns ?? [
        ["Rank", "rank"],
        ["Name", "fullName"],
        ["Email", "email"],
        ...(includePhone ? [["Phone", "phone"]] : []),
        ...(includeCollege ? [["College", "collegeName"]] : []),
        ["Score", "totalScore"],
        ["Correct Answers", "correctCount"],
        ["Answered Questions", "answeredCount"],
        ["BI Coins", "coinsEarned"],
        ["Total Response Time (ms)", "totalElapsedMs"],
      ];
      const sheet = XLSX.utils.aoa_to_sheet([
        columns.map(([label]) => label),
        ...entries.map((entry) => columns.map(([, key]) => entry[key] ?? "")),
      ]);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, sheet, leaderboardColumns ? "Leaderboard" : "Participants");
      const filename = quiz.title.trim().replace(/[^\p{L}\p{N}_-]+/gu, "-");
      XLSX.writeFile(workbook, `${filename || "quiz"}-${leaderboardColumns ? "leaderboard" : "participants"}.xlsx`);
      onClose();
    } catch (err) {
      setError(err.message || "Failed to export participants.");
    } finally {
      setExporting(false);
    }
  }

  return (
    <Modal
      open
      width={440}
      title={leaderboardColumns ? "Export leaderboard" : "Export quiz participants"}
      onClose={() => !exporting && onClose()}
    >
      <div
        className="quiz-export"
        style={{
          "--export-accent": T.primary,
          "--export-border": T.cardBorder,
          "--export-text": T.textPrimary,
          "--export-secondary": T.textSecondary,
        }}
      >
        <div className="quiz-export__summary">
          <span className="quiz-export__file-icon">
            <FileSpreadsheet size={20} aria-hidden="true" />
          </span>
          <div>
            <strong>{quiz.title}</strong>
            <div className="quiz-export__meta">
              {participantCount.toLocaleString()}{" "}
              {participantCount === 1 ? "participant" : "participants"} · Excel (.xlsx)
            </div>
          </div>
        </div>
        {leaderboardColumns ? (
          <p className="quiz-export__meta">
            {leaderboardColumns.map(([label]) => label).join(" · ")}
          </p>
        ) : (
          <fieldset className="quiz-export__options" disabled={exporting}>
            <legend>Optional columns</legend>
            {[
              [Phone, "Include phone number", includePhone, setIncludePhone],
              [GraduationCap, "Include college", includeCollege, setIncludeCollege],
            ].map(([Icon, label, checked, setChecked]) => (
              <label key={label} className="quiz-export__option">
                <Icon size={17} aria-hidden="true" />
                <span>{label}</span>
                <input
                  className="quiz-export__switch"
                  type="checkbox"
                  role="switch"
                  checked={checked}
                  onChange={(event) => setChecked(event.target.checked)}
                />
              </label>
            ))}
          </fieldset>
        )}
        {error && (
          <p className="quiz-export__error" role="alert" style={{ color: T.danger.text, background: T.danger.bg }}>
            {error}
          </p>
        )}
        <div className="quiz-export__actions">
          <Button variant="ghost" onClick={onClose} disabled={exporting}>
            Cancel
          </Button>
          <Button onClick={exportParticipants} disabled={exporting}>
            {exporting ? <Spinner size={15} /> : <Download size={15} aria-hidden="true" />}
            {exporting ? "Exporting…" : "Download Excel"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}