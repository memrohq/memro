// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useEffect, useMemo, useState } from "react";
import { Empty, Icon, PageHeader, Panel, Skeleton } from "../components/ui";
import CoordinationHealth from "./CoordinationHealth";
import { api } from "../lib/api";
import { csvCell } from "../lib/csv";
import { percent, workCSV, workReport } from "../lib/team-work";

const isoDay = (date) => date.toISOString().slice(0, 10);
const money = (amount) => new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(amount || 0);
const within = (value, start) => value && new Date(value) >= start;

function Stat({ label, value, foot, icon }) {
  return <div className="card p-5 min-w-0">
    <div className="flex items-center justify-between gap-2"><p className="text-[13px] text-muted">{label}</p><span className="size-8 rounded-[10px] bg-accent-soft border border-accent-line flex items-center justify-center"><Icon name={icon} className="!text-[17px] text-accent" /></span></div>
    <p className="text-[30px] leading-none font-semibold tracking-[-0.03em] tabular mt-4">{value}</p>
    <p className="text-[12px] text-muted mt-3">{foot}</p>
  </div>;
}

function Trend({ days, completed, conflicts, merged }) {
  const max = Math.max(1, ...completed, ...conflicts, ...merged);
  return <div className="space-y-3" role="img" aria-label="Daily completed tasks, merged PRs and conflict events">
    <div className="flex flex-wrap items-center gap-4 text-[12px] text-muted"><span className="inline-flex items-center gap-1.5"><i className="size-2 rounded-full bg-accent" />Completed tasks</span><span className="inline-flex items-center gap-1.5"><i className="size-2 rounded-full bg-ok" />Merged PRs</span><span className="inline-flex items-center gap-1.5"><i className="size-2 rounded-full bg-warn" />Conflict events</span></div>
    <div className="flex items-end gap-1 h-36 border-b border-line px-1">
      {days.map((day, i) => <div key={day} className="group relative flex-1 flex items-end justify-center gap-0.5 h-full" title={`${day}: ${completed[i]} completed, ${merged[i]} merged, ${conflicts[i]} conflicts`}>
        <span className="w-1/3 rounded-t bg-accent/75" style={{ height: `${Math.max(completed[i] ? 4 : 0, (completed[i] / max) * 100)}%` }} />
        <span className="w-1/3 rounded-t bg-ok/75" style={{ height: `${Math.max(merged[i] ? 4 : 0, (merged[i] / max) * 100)}%` }} />
        <span className="w-1/3 rounded-t bg-warn/70" style={{ height: `${Math.max(conflicts[i] ? 4 : 0, (conflicts[i] / max) * 100)}%` }} />
        {(i === 0 || i === days.length - 1 || i % Math.ceil(days.length / 6) === 0) && <span className="absolute top-full mt-2 text-[10px] text-subtle whitespace-nowrap">{new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" })}</span>}
      </div>)}
    </div>
  </div>;
}

function WorkPanel({ report, people, project, days }) {
  const [person, setPerson] = useState("");
  const work = useMemo(() => workReport(report, days, project, person), [report, days, project, person]);
  const { daily, current, previous } = work;
  const names = new Map(people.map(p => [p.user_id, p.email]));
  const choices = [...new Set(report.rows.map(row => row.person || "unknown"))].sort();
  return <Panel title="Throughput and conflicts" description={`Last ${days} UTC days compared with the preceding ${days}. The person filter applies to this panel and its CSV.`}>
    <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
      <select className="input h-9 w-auto max-w-full" aria-label="Person for throughput and conflicts" value={person} onChange={event => setPerson(event.target.value)}>
        <option value="">All people</option>
        {choices.map(id => <option key={id} value={id}>{id === "unknown" ? "Unattributed" : names.get(id) || id}</option>)}
      </select>
      <button className="btn-secondary h-9" onClick={() => saveCSV(workCSV(work, project, person), `memro-work-${days}d.csv`)}>Export work CSV</button>
    </div>
    <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-3 mb-5">
      <Stat label="Tasks completed" value={current.completed} foot={`${previous.completed} previously · ${current.landed} with a commit now`} icon="task_alt" />
      <Stat label="PRs reported merged" value={current.merged} foot={`${previous.merged} previously`} icon="merge" />
      <Stat label="Conflict events" value={current.conflicts} foot={`${previous.conflicts} previously · ${current.resolved} clean resolutions recorded`} icon="warning" />
      <Stat label="Possible false blocks" value={percent(current.stale, current.blocks)} foot={`${current.stale} of ${current.blocks} blocks · ${percent(previous.stale, previous.blocks)} previously`} icon="timer" />
    </div>
    <p className="text-[13px] mb-2"><strong>{current.premerge} pre-merge warnings</strong> · {percent(current.premerge, current.conflicts)} of conflict events, compared with {previous.premerge} ({percent(previous.premerge, previous.conflicts)}) previously.</p>
    <p className="text-[12px] text-muted mb-5">Pair notifications and push warnings signal overlap risk. A quiet holder may still be working. Neither a quiet holder nor a clean resolution proves a block was wrong. A dash means no samples.</p>
    <Trend days={daily.map(r => r.day)} completed={daily.map(r => r.completed)} conflicts={daily.map(r => r.conflicts)} merged={daily.map(r => r.merged)} />
    <p className="mt-10 text-[12px] text-muted">Work is attributed to the completing actor or reporting identity. Project filters exclude records without a project, including older blocked checks.</p>
  </Panel>;
}

function downloadCSV(rows, spend, filename) {
	const cell = csvCell;
	const lines = ["type,date,person,project,task,completed_tasks,conflict_events,usd", ...rows.map((r) => ["daily", r.day, "", "", "", r.completed, r.conflicts, ""].map(cell).join(","))];
	for (const row of spend?.by_person || []) lines.push(["person", "", row.person_id, "", "", "", "", row.usd].map(cell).join(","));
	for (const row of spend?.by_agent || []) lines.push(["agent", "", row.agent_id, "", "", "", "", row.usd].map(cell).join(","));
	for (const row of spend?.by_project || []) lines.push(["project", "", "", row.project, "", "", "", row.usd].map(cell).join(","));
	for (const row of spend?.by_task || []) lines.push(["task", "", "", "", row.task_id, "", "", row.usd].map(cell).join(","));
	saveCSV(lines.join("\n"), filename);
}

function saveCSV(body, filename) {
  const url = URL.createObjectURL(new Blob([body], { type: "text/csv;charset=utf-8" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: filename });
  link.click();
  URL.revokeObjectURL(url);
}

export default function TeamMetrics({ apiBase, auth }) {
  const [teams, setTeams] = useState(null);
  const [teamId, setTeamId] = useState("");
  const [days, setDays] = useState(30);
  const [project, setProject] = useState("");
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let alive = true;
    api(apiBase, "/orgs", { auth }).then((items) => {
      if (!alive) return;
      const usable = (items || []).filter((item) => item.role !== "billing");
      setTeams(usable);
      setTeamId((current) => usable.some((item) => item.tenant_id === current) ? current : usable[0]?.tenant_id || "");
    }).catch((err) => { if (alive) { setTeams([]); setError(err.message); } });
    return () => { alive = false; };
  }, [apiBase, auth.sessionToken]);

  useEffect(() => {
    if (!teamId) return;
    let alive = true;
    const headers = { "X-Team-Id": teamId };
    setLoading(true);
    setData(null);
    setError("");
    Promise.all([
      api(apiBase, "/coordination/tasks", { auth, headers }),
      api(apiBase, `/coordination/health?view=work&days=${days}`, { auth, headers }).catch(() => null),
      api(apiBase, `/tenant/${teamId}/members`, { auth }).catch(() => []),
      api(apiBase, "/coordination/spend/today", { auth, headers }).catch(() => null),
    ]).then(([taskResponse, work, people, spend]) => {
      if (!alive) return;
      const available = work?.start && Array.isArray(work.rows);
      if (!available) setError("Throughput and conflicts are unavailable. Check that your server supports team reporting.");
      setData({ tasks: taskResponse?.tasks || [], work: available ? work : null, people: people || [], spend });
    }).catch((err) => { if (alive) setError(err.message); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [apiBase, auth.sessionToken, teamId, days]);

  const projects = useMemo(() => [...new Set([...(data?.tasks || []).map(task => task.repo), ...(data?.work?.rows || []).map(row => row.project), project].filter(Boolean))].sort(), [data, project]);
  const view = useMemo(() => {
    const end = new Date();
    end.setUTCHours(0, 0, 0, 0);
    const currentStart = new Date(end);
    currentStart.setUTCDate(end.getUTCDate() - (days - 1));
    const tasks = (data?.tasks || []).filter((task) => !project || task.repo === project);
    const completed = tasks.filter((task) => task.state === "completed" && within(task.updated_at, currentStart));
    const waiting = tasks.filter((task) => task.state === "waiting_for_input");
    const waitingHours = waiting.reduce((sum, task) => sum + (task.question?.asked_at ? Math.max(0, Date.now() - new Date(task.question.asked_at).getTime()) / 3600000 : 0), 0);
    const dates = Array.from({ length: days }, (_, i) => { const date = new Date(currentStart); date.setUTCDate(currentStart.getUTCDate() + i); return isoDay(date); });
    return { completed, waiting, waitingHours, dates };
  }, [data, days, project]);

  const team = teams?.find((item) => item.tenant_id === teamId);
  const exportRows = () => downloadCSV(workReport(data.work, days, project).daily, data?.spend, `memro-team-metrics-${days}d.csv`);
  const spend = data?.spend;
  const cost = project ? (spend?.by_project || []).find((item) => item.project === project)?.usd || 0 : spend?.today_usd || 0;

  return <div className="space-y-6">
    <PageHeader title="Team metrics" description="Throughput, coordination events, waiting time, and reported spend from your team's activity.">
      <div className="flex flex-wrap gap-2">
        {teams?.length > 0 && <select className="input h-9 w-auto" aria-label="Team" value={teamId} onChange={(event) => { setTeamId(event.target.value); setProject(""); setData(null); setError(""); }}>
          <option value="">Personal account</option>
          {teams.map((item) => <option key={item.tenant_id} value={item.tenant_id}>{item.name}</option>)}
        </select>}
        <select className="input h-9 w-auto" aria-label="Project" value={project} onChange={(event) => setProject(event.target.value)}>
          <option value="">All projects</option>{projects.map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
        <select className="input h-9 w-auto" aria-label="Reporting period" value={days} onChange={(event) => { setData(null); setDays(Number(event.target.value)); }}>
          <option value={7}>7 days</option><option value={30}>30 days</option>
        </select>
        <button className="btn-secondary h-9" onClick={exportRows} disabled={loading || !data?.work}><Icon name="download" className="!text-[17px]" />Export team CSV</button>
      </div>
    </PageHeader>
    {teams && !project && <CoordinationHealth key={JSON.stringify([apiBase, auth.sessionToken, teamId, days])}
      apiBase={apiBase} auth={auth} teamId={teamId} days={days} dates={view.dates} />}
    {error && <div role="alert" className="rounded-xl border border-danger/30 bg-danger/5 p-4 text-[13px] text-danger">Couldn't load team metrics: {error}</div>}
    {team && <p className="text-[12px] text-muted">{team.name} · reporting window: the last {days} days · costs shown for today in USD</p>}
    {teamId && <>
      {loading && !data && <Skeleton className="h-36 w-full" />}
      {data && <>
      {data.work && <WorkPanel key={JSON.stringify([teamId, days])} report={data.work} people={data.people} project={project} days={days} />}
      <div className="grid sm:grid-cols-2 gap-3">
          <Stat label="Waiting on a person" value={view.waiting.length} foot={`${view.waitingHours.toFixed(1)} total hours waiting`} icon="hourglass_top" />
          <Stat label="Spend today" value={spend ? money(cost) : "—"} foot={spend ? "Reported tool costs" : "Spend reporting is not available yet"} icon="payments" />
      </div>
      <Panel title="Spend breakdown" description="Today's reported costs">
        {!spend ? <p className="text-[13px] text-muted">Spend visibility becomes available when the server's spend ledger is enabled.</p> : !(spend.today_usd > 0 || [spend.by_person, spend.by_agent, spend.by_project, spend.by_task].some((items) => (items || []).length > 0)) ? <Empty icon="payments" title="No reported spend today" /> : <div className="grid md:grid-cols-2 xl:grid-cols-4 gap-5">
          {[
            ["By person", spend.by_person || [], (item) => item.person_id],
            ["By agent", spend.by_agent || [], (item) => item.agent_id],
            ["By project", spend.by_project || [], (item) => item.project],
            ["By task", spend.by_task || [], (item) => item.task_id],
          ].map(([label, items, keyOf]) => <div key={label}><p className="label mb-2">{label}</p><div className="divide-y divide-line">{items.slice(0, 8).map((item) => <div key={keyOf(item)} className="flex justify-between gap-3 py-2.5 text-[12px]"><span className="truncate">{keyOf(item)}</span><span className="tabular font-medium shrink-0">{money(item.usd)}</span></div>)}</div></div>)}
        </div>}
      </Panel>
      <Panel title="Recently updated completed tasks" description="Team task list by last update. The throughput panel above uses completion times." >
        {view.completed.length === 0 ? <Empty icon="task_alt" title="No completed tasks in this period" /> : <div className="overflow-x-auto"><table className="w-full text-left text-[13px]"><thead><tr className="text-[11px] uppercase tracking-wide text-subtle"><th className="font-medium py-2 pr-4">Task</th><th className="font-medium py-2 pr-4">Project</th><th className="font-medium py-2 pr-4">Assignee</th><th className="font-medium py-2">Updated</th></tr></thead><tbody className="divide-y divide-line">{[...view.completed].sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || "")).slice(0, 20).map((task) => <tr key={task.id}><td className="py-3 pr-4"><span className="block font-medium">{task.title}</span><span className="text-[11px] text-muted font-mono">{task.id}</span></td><td className="py-3 pr-4">{task.repo}</td><td className="py-3 pr-4 font-mono text-[12px]">{task.assignee || "—"}</td><td className="py-3 text-muted">{task.updated_at ? new Date(task.updated_at).toLocaleDateString() : "—"}</td></tr>)}</tbody></table></div>}
      </Panel>
      </>}
    </>}
  </div>;
}
