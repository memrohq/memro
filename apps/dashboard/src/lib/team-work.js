// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { csvCell } from "./csv.js";

const metrics = ["completed", "landed", "merged", "conflicts", "premerge", "resolved", "blocks", "stale"];
const empty = () => Object.fromEntries(metrics.map(key => [key, 0]));
function add(total, row) {
  for (const key of metrics) total[key] += row[key] ?? 0;
  return total;
}

export function percent(n, total) {
  return total ? (100 * n / total).toFixed(1) + "%" : "—";
}

// Anchor both periods to the server's UTC day, including days with no activity.
export function workReport(report, days, project = "", person = "") {
  const start = Date.parse(report.start + "T00:00:00Z");
  const rows = Array.from({ length: days * 2 }, (_, i) => ({
    day: new Date(start + (i - days) * 86400000).toISOString().slice(0, 10),
    ...empty(),
  }));
  const byDay = new Map(rows.map(row => [row.day, row]));
  for (const row of report.rows) {
    if (project && row.project !== project) continue;
    if (person && (row.person || "unknown") !== person) continue;
    const day = byDay.get(row.day);
    if (day) add(day, row);
  }
  const daily = rows.slice(days);
  return { daily, rows, current: daily.reduce(add, empty()), previous: rows.slice(0, days).reduce(add, empty()) };
}

export function workCSV({ rows }, project, person) {
  const header = "period,date_utc,project,person_id,completed_tasks,with_commit,merged_prs,conflict_events,premerge_warnings,clean_resolutions,blocked_checks,quiet_holder_blocks,premerge_pct,quiet_holder_pct";
  return [header, ...rows.map((row, i) => [
    i < rows.length / 2 ? "previous" : "current", row.day, project, person,
    ...metrics.map(key => row[key]),
    percent(row.premerge, row.conflicts), percent(row.stale, row.blocks),
  ].map(csvCell).join(","))].join("\n");
}
