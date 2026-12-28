import { useEffect, useRef, useState } from "react";
import { ChevronDown, Copy, ExternalLink, Globe, Lock, MonitorPlay } from "lucide-react";
import { Button, toast } from "../../components/ui/index.jsx";
import { request } from "../../services/api.service.js";
import "./Viewer.css";

export default function ViewerControls({ id, completed }) {
  const path = `/quiz/${id}/viewer/link`;
  const [token, setToken] = useState(null);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);

  // A delayed settings read must not undo a newer create/revoke in the UI.
  const latestRequest = useRef(0);
  async function update(method) {
    const current = ++latestRequest.current;
    setBusy(true);
    try {
      const result = await request(method, path);
      if (current !== latestRequest.current) return;
      setToken(result.token);
      setFailed(false);
    } catch {
      if (current === latestRequest.current) setFailed(true);
    } finally {
      if (current === latestRequest.current) setBusy(false);
    }
  }

  useEffect(() => { update("GET"); }, [path]);

  const url = token
    ? `${location.origin}/watch/${id}#${token}`
    : `${location.origin}/present/${id}`;

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      toast("Viewer link copied", "success");
    } catch {
      toast("Select and copy the link manually.", "error");
    }
  }

  const AccessIcon = token ? Globe : Lock;
  const access = busy ? "Checking…" : failed ? "Access unknown"
    : token ? "Anyone with the link" : "Admins only";
  const sharedContent = completed
    ? "the podium, player names and final scores"
    : "live questions, player names and the final leaderboard";

  return (
    <details className="viewer-controls">
      <summary>
        <MonitorPlay size={19} aria-hidden="true" />
        <strong>Quiz Viewer &amp; Leaderboard</strong>
        <span className={token && !busy && !failed ? "viewer-access shared" : "viewer-access"}>
          {!busy && !failed && <AccessIcon size={13} aria-hidden="true" />}
          {access}
        </span>
        <ChevronDown className="viewer-chevron" size={17} aria-hidden="true" />
      </summary>
      <div className="viewer-settings">
        {busy ? <p role="status">Loading link…</p> : failed ? (
          <Button size="sm" onClick={() => update("GET")}>Reload link settings</Button>
        ) : (
          <>
            <p>{token
              ? `Anyone with this link can see ${sharedContent} until you revoke it.`
              : `A public link would share ${sharedContent} with anyone who has it until revoked.`}</p>
            <div className="viewer-url">
              <input readOnly aria-label="Viewer URL" value={url} onFocus={e => e.target.select()} />
              <Button size="sm" variant="ghost" onClick={copy}><Copy size={14} /> Copy link</Button>
            </div>
            <a href={`/present/${id}`} target="_blank" rel="noopener noreferrer">
              {completed ? "Open admin leaderboard" : "Open viewer"} <ExternalLink size={14} aria-hidden="true" />
            </a>
            <Button variant={token ? "danger" : "secondary"} size="sm" onClick={() => update(token ? "DELETE" : "POST")}>
              {token ? "Revoke public link" : "Create public link"}
            </Button>
          </>
        )}
      </div>
    </details>
  );
}
