// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import AgentSummary from "./AgentSummary";
import { useEffect, useRef, useState } from "react";
import { Panel } from "../components/ui";
import { api } from "../lib/api";
import { fileOwners, healthCharts, timelineUrl } from "../lib/coordination-health";

const format = n => n.toLocaleString(undefined, { maximumFractionDigits: 1 });

function Chart({ chart, dates }) {
  const { label, last, points, unit, max } = chart;
  return <div className="rounded-xl border border-line p-4 min-w-0">
    <h4 className="text-[13px] font-medium">{label}</h4>
    {!last ? <p className="my-4 text-xs text-muted">No observations</p> : <>
      <div className="mt-2 flex items-baseline justify-between gap-2">
        <strong className="text-xl tabular">{format(last.value)}{unit}</strong>
        <span className="text-xs text-muted">{last.day}</span>
      </div>
      <div className="mt-3 flex h-12 gap-1 items-end" aria-hidden="true">
        {points.map((point, i) => <span key={dates[i]} className={"flex-1 rounded-t " + (point ? "bg-accent" : "bg-line")}
          style={{ height: point ? Math.max(5, point.value / max * 100) + "%" : "1px" }}
          title={dates[i] + " · " + (point ? format(point.value) + unit : "No observations")} />)}
      </div>
      <details className="mt-2 text-xs text-muted"><summary className="cursor-pointer">Daily values</summary>
        {points.map(p => p && <div className="flex justify-between mt-1 tabular" key={p.day}>
          <span>{p.day}</span><span>{format(p.value)}{unit} · n={p.samples}</span>
        </div>)}
      </details>
    </>}
  </div>;
}

// Fetch only when requested. Do not retain messages or claim descriptions.
function FileOwners({ apiBase, auth, teamId }) {
  const [snapshot, setSnapshot] = useState(null);
  const [busy, setBusy] = useState(false);
  async function load() {
    setBusy(true);
    try {
      const headers = teamId ? { "X-Team-Id": teamId } : {};
      const data = await api(apiBase, "/coordination/active", { auth, headers });
      setSnapshot({ rows: fileOwners(data.claims || []), at: new Date().toLocaleTimeString() });
    } catch {
      setSnapshot({ error: true });
    } finally {
      setBusy(false);
    }
  }
  return <section className="space-y-2">
    <button type="button" className="btn-secondary" disabled={busy} onClick={load}>
      {busy ? "Loading…" : snapshot ? "Refresh file owners" : "Show file owners"}
    </button>
    {snapshot?.error ? <p role="alert">Could not load file owners.</p> : snapshot && <>
      <p className="text-xs text-muted" role="status">{snapshot.rows.length} file claims at {snapshot.at}</p>
      <ul className="max-h-64 overflow-auto divide-y divide-line">{snapshot.rows.map((row, i) =>
        <li key={i} className="py-2 break-all text-[13px]">
          <strong>{row.path}</strong>
          <p className="text-muted">{[row.agent, row.session, row.machine,
            row.expiry ? "Expires " + new Date(row.expiry).toLocaleString() : "Expiry unavailable"].filter(Boolean).join(" · ")}</p>
        </li>)}</ul>
    </>}
  </section>;
}

// The parent remounts the panel on scope changes. Never render the previous
// team's observations or a late session response under another selection.
export default function CoordinationHealth({ apiBase, auth, teamId, days, dates }) {
  const [report, setReport] = useState(null);
  const [session, setSession] = useState("");
  const input = useRef(null);
  function showSession(next) {
    if (next !== session) { setHistory(null); setSession(next); }
    if (input.current) {
      input.current.value = next;
      input.current.focus();
      input.current.scrollIntoView({ block: "center" });
    }
  }
  const [history, setHistory] = useState(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let live = true;
    const headers = teamId ? { "X-Team-Id": teamId } : {};
    api(apiBase, "/coordination/health?days=" + days, { auth, headers })
      .then(value => { if (live) setReport(value); })
      .catch(err => { if (live) setError(err.message); });
    return () => { live = false; };
  }, [apiBase, auth.sessionToken, teamId, days, refresh]);
  useEffect(() => {
    if (!session) return;
    let live = true;
    const headers = teamId ? { "X-Team-Id": teamId } : {};
    api(apiBase, timelineUrl(session), { auth, headers })
      .then(value => { if (live) setHistory(value.timeline || []); })
      .catch(err => { if (live) setHistory({ error: err.message }); });
    return () => { live = false; };
  }, [apiBase, auth.sessionToken, teamId, session, refresh]);

  const charts = healthCharts(report?.series, dates);
  const machines = report?.machines || [];
  const oldest = Math.max(1, ...machines.map(m => m.age_seconds));
  return <>
    <AgentSummary apiBase={apiBase} auth={auth} teamId={teamId} onSession={showSession} />
    <Panel title="Coordination health" description={(teamId ? "Team" : "Personal") + " · All projects · Latest observed values by UTC day"}
    action={<button className="btn-secondary" onClick={() => { setError(""); setReport(null); setHistory(null); setRefresh(x => x + 1); }}>Refresh</button>}>
    {error ? <p role="alert">{error}</p> : !report ? <p role="status">Loading health…</p> : <div className="space-y-5">
      <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
        {charts.map(chart => <Chart key={chart.id} chart={chart} dates={dates} />)}
      </div>
      <p className="text-xs text-muted">A quiet holder may still be working. An accepted overlap can be intentional. Hook timing appears when shared by a client.</p>
      <FileOwners apiBase={apiBase} auth={auth} teamId={teamId} />
      <h3 className="font-medium text-sm">Last machine sync</h3>
      {!machines.length && <p className="text-xs text-muted">No sync recorded.</p>}
      {machines.map(m => <div key={m.machine_id} className="grid gap-2 sm:grid-cols-3 items-center text-xs">
        <span className="break-all">{m.machine_id}</span>
        <div className="bg-line h-1.5 rounded-full"><div className={(m.fresh ? "bg-accent" : "bg-warning") + " h-full rounded-full"} style={{ width: m.age_seconds / oldest * 100 + "%" }} /></div>
        <span>{format(m.age_seconds)} s ago · {m.fresh ? "Fresh" : "Stale"}</span>
      </div>)}
    </div>}
      <form className="mt-5 flex flex-wrap gap-2 items-center border-t border-line pt-5" onSubmit={e => {
        e.preventDefault();
        showSession(input.current.value.trim());
      }}>
        <label className="text-sm font-medium" htmlFor="agent-history">Agent timeline</label>
        <input ref={input} className="input flex-1 min-w-0" id="agent-history" name="session" placeholder="Choose or enter a session" list="agent-sessions" required maxLength={200} />
        <datalist id="agent-sessions">{report?.sessions?.map(id => <option key={id} value={id} />)}</datalist>
        <button className="btn-secondary">View history</button>
      </form>
      {session && <div className="text-[13px] break-words" aria-live="polite">
        <p className="text-muted mb-3 break-all">{session} · Latest 100 events</p>
        {!history ? "Loading…" : history.error ? <p role="alert">{history.error}</p> : !history.length ? "No events recorded." :
          <ol className="divide-y divide-line max-h-96 overflow-auto">{history.map(row => <li key={row.id} className="grid gap-2 py-3 sm:grid-cols-[11rem_1fr]">
            <time className="text-muted tabular" dateTime={row.at}>{new Date(row.at).toLocaleString()}</time>
            <div className="min-w-0 break-all"><strong>{row.outcome || row.kind}</strong> {row.resource}
              {row.detail && <p className="text-muted">{row.detail}</p>}
            </div>
          </li>)}</ol>}
      </div>}
    </Panel>
  </>;
}
