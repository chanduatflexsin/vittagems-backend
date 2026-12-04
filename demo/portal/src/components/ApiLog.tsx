import { useEffect, useState } from 'react';
import { clearLog, getLog, subscribeLog, LogEntry } from '../lib/api';

/** Every request the portal sends to the Settlement API, with the exact request and response. */
export function ApiLogButton() {
  const [open, setOpen] = useState(false);
  const [, force] = useState(0);
  useEffect(() => subscribeLog(() => force((n) => n + 1)), []);
  const entries = getLog();
  return (
    <>
      <button className="btn ghost" onClick={() => setOpen(!open)}>API calls <span className="pill">{entries.length}</span></button>
      {open && (
        <aside className="drawer">
          <header><b>API calls</b><span><button className="btn ghost" onClick={clearLog}>Clear</button><button className="btn ghost" onClick={() => setOpen(false)}>✕</button></span></header>
          <p className="muted small">Live requests this portal makes to the Settlement API (background polling is hidden).</p>
          {entries.length === 0 && <div className="empty">No calls yet.</div>}
          {entries.map((e) => <Entry key={e.id} e={e} />)}
        </aside>
      )}
    </>
  );
}

function Entry({ e }: { e: LogEntry }) {
  const [open, setOpen] = useState(false);
  const ok = typeof e.status === 'number' && e.status < 400;
  return (
    <div className={`log ${ok ? 'ok' : 'err'}`}>
      <div className="log-h" onClick={() => setOpen(!open)}>
        <b>{e.method}</b> <span className="mono">{e.path}</span>
        <span className="log-s">{e.status} · {Math.round(e.ms)}ms</span>
      </div>
      <small className="muted">{new Date(e.at).toLocaleTimeString()} · {e.auth}</small>
      {open && (
        <>
          {e.request !== undefined && <><small>Request</small><pre>{JSON.stringify(e.request, null, 2)}</pre></>}
          <small>Response</small><pre>{JSON.stringify(e.response, null, 2)}</pre>
        </>
      )}
    </div>
  );
}
