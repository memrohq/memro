// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useEffect, useState } from "react";
import { Panel } from "../components/ui";
import { api } from "../lib/api";
import { summaryView, testResult } from "../lib/agent-summary";

const labels = entries => entries.map(([name, count]) => count + " " + name.replaceAll("_", " ")).join(" · ") || "None recorded";

function Report({ data, onSession }) {
  const { agents, waiting, prs, changes, counts, problems, conflicts } = summaryView(data);
  return <div className="space-y-4 text-[13px] break-words">
    <div className="flex flex-wrap gap-2 justify-between items-center">
      <strong className={waiting ? "text-warn" : "text-muted"}>{waiting} waiting for you</strong>
      <span className="text-xs text-muted">{new Date(data.since).toLocaleString()} – {new Date(data.until).toLocaleString()}</span>
    </div>
    <div className="grid sm:grid-cols-2 gap-4">
      <div><p className="label mb-1">Task transitions</p>{labels(counts)}</div>
      <div><p className="label mb-1">Conflict events</p>{labels(conflicts)}</div>
    </div>
    {problems.length > 0 && <details open>
      <summary className="font-medium cursor-pointer">Task issues · {problems.length} shown</summary>
      {problems.map((row, i) => <p key={i} className="mt-2">
        <strong>{row.title || row.task_id}</strong> · {row.state.replaceAll("_", " ")}{row.note && " — " + row.note}
      </p>)}
    </details>}
    <details>
      <summary className="font-medium cursor-pointer">Pull request changes · {changes}{changes > prs.length && ` (latest ${prs.length} shown)`}</summary>
      {prs.map((pr, i) => <div key={i} className="mt-2">
        <span>{pr.session} {pr.action} </span>
        <a className="text-accent underline" href={pr.url} target="_blank" rel="noopener noreferrer">{pr.url.slice(19).replace("/pull/", " #")}</a>
      </div>)}
    </details>
    <h3 className="label">Recent agents · Select a session for its timeline</h3>
    {!agents.length && <p className="text-muted">No agent activity recorded in this period.</p>}
    <ul className="divide-y divide-line max-h-80 overflow-auto">
      {agents.map(agent => <li key={agent.session} className="grid sm:grid-cols-[minmax(9rem,1fr)_2fr] gap-2 py-3">
        <div className="break-all">
          <button className="font-medium text-accent hover:underline text-left" onClick={() => onSession(agent.session)}>{agent.session}</button>
          <p className="text-xs text-muted">{agent.machine}</p>
        </div>
        <div className="min-w-0">
          <strong className={agent.waiting ? "text-warning" : ""}>{(agent.state || "Active").replaceAll("_", " ")}</strong>
          {agent.task && " · " + agent.task}
          {agent.summary && <p className="mt-1 text-muted">{agent.summary}</p>}
          <p className={agent.tests?.ok === false ? "text-danger" : "text-muted"}>{testResult(agent.tests)}</p>
        </div>
      </li>)}
    </ul>
  </div>;
}

// Team/account changes remount this component with the health panel.
export default function AgentSummary({ apiBase, auth, teamId, onSession }) {
  const [period, setPeriod] = useState("12h");
  const [request, setRequest] = useState(0);
  const [report, setReport] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!request) return;
    let live = true;
    const headers = teamId ? { "X-Team-Id": teamId } : {};
    api(apiBase, "/coordination/summary?since=" + period, { auth, headers })
      .then(data => { if (live) setReport(data); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [apiBase, auth.sessionToken, teamId, period, request]);
  function load(next) {
    setReport(null);
    setFailed(false);
    setPeriod(next);
    setRequest(n => n + 1);
  }
  return <Panel title="Daily summary" description={(teamId ? "Team" : "Personal") + " · All projects"}
    bodyClass={request ? "p-5" : "hidden"}
    action={<div className="flex flex-wrap justify-end gap-2">
      <select className="input h-9 w-auto" aria-label="Summary period" value={period} onChange={e => load(e.target.value)}>
        <option value="12h">Last 12 hours</option><option value="24h">Last 24 hours</option>
        <option value="7d">Last 7 days</option><option value="30d">Last 30 days</option>
      </select>
      <button className="btn-secondary" onClick={() => load(period)}>{request ? "Refresh summary" : "Show summary"}</button>
    </div>}>
    {failed ? <p role="alert">Summary unavailable. Check your access or try again.</p> :
      report ? <Report data={report} onSession={onSession} /> : <p role="status">Loading summary…</p>}
  </Panel>;
}
