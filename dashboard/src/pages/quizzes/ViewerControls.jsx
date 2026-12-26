import { useEffect, useRef, useState } from "react";
import { MonitorPlay, Copy } from "lucide-react";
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

  return (
    <section className="viewer-controls">
      <strong><MonitorPlay size={18} /> Live quiz viewer</strong>
      {failed ? (
        <Button size="sm" onClick={() => update("GET")} disabled={busy}>Reload link settings</Button>
      ) : busy ? "Loading link…" : (
        <>
          <p>{completed ? "Final standings" : "Live quiz and final standings"} · No automatic expiry</p>
          <p>{token
            ? completed
              ? "Anyone with this link can see all player names, ranks and scores until you revoke it."
              : "Anyone with this link can see live questions, player names and final standings until you revoke it."
            : completed ? "Only signed-in admins can watch." : "Only signed-in admins can watch. A public link shares lobby names and live questions outside assigned groups."}</p>
          <input readOnly aria-label="Viewer URL" value={url} onFocus={e => e.target.select()} />
          <Button size="sm" variant="ghost" onClick={copy}><Copy size={14} /> Copy link</Button>
          <a href={url} target="_blank" rel="noopener noreferrer">Open viewer ↗</a>
          <Button variant={token ? "danger" : "secondary"} size="sm" onClick={() => update(token ? "DELETE" : "POST")}>
            {token ? "Revoke public link" : "Create public link"}
          </Button>
        </>
      )}
    </section>
  );
}
