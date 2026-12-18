import { useEffect, useState } from "react";
import { MonitorPlay, Copy } from "lucide-react";
import { Button, toast } from "../../components/ui/index.jsx";
import { request } from "../../services/api.service.js";
import "./Viewer.css";

export default function ViewerControls({ id, completed }) {
  const path = `/quiz/${id}/viewer/link`;
  const [token, setToken] = useState(null);
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);

  async function update(method) {
    setBusy(true);
    try {
      const result = await request(method, path);
      setToken(result.token);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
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
          {completed && <p>Final standings remain available for one hour after completion.</p>}
          <p>{token
            ? "Anyone with this link can see player names, avatars, questions when voting starts, and results after voting. Revoking it stops public viewing."
            : completed ? "Only signed-in admins can watch." : "Only signed-in admins can watch. A public link shares lobby names and live questions outside assigned groups."}</p>
          <input readOnly aria-label="Viewer URL" value={url} onFocus={e => e.target.select()} />
          <Button size="sm" variant="ghost" onClick={copy}><Copy size={14} /> Copy link</Button>
          <a href={url} target="_blank" rel="noopener noreferrer">Open viewer ↗</a>
          {(!completed || token) && <Button variant={token ? "danger" : "secondary"} size="sm" onClick={() => update(token ? "DELETE" : "POST")}>
            {token ? "Revoke public link" : "Create public link"}
          </Button>}
        </>
      )}
    </section>
  );
}
