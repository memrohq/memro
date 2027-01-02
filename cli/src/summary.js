// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
// memro summary: what every agent did in a period, from GET /coordination/summary (#294).

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const counts = (map = {}) => Object.entries(map).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ");
const tests = (t) => !t ? "" : t.ok === false ? `  tests failed${t.command ? `: ${t.command}` : ""}` : t.ok ? "  tests passed" : "";

/** Plain lines for the terminal; the caller adds color. */
export function summaryLines(data, since) {
  const lines = [`Summary for the last ${since}`];
  const prs = data?.prs || [];
  const total = data?.pr_count ?? prs.length;
  const page = total > prs.length ? ` (latest ${prs.length} shown)` : "";
  lines.push("", `PRs: ${total ? plural(total, "change") : "none"}${page}`);
  for (const p of prs) lines.push(`  ${p.action.padEnd(7)} ${p.url}  (${p.session})`);

  const tasks = data?.tasks || {};
  lines.push("", `Tasks: ${counts(tasks.counts) || "none"}`);
  for (const t of tasks.problems || []) lines.push(`  ${t.state}: ${t.title}${t.note ? ` (${t.note})` : ""}`);

  const conflicts = counts(data?.conflicts);
  lines.push("", `Conflicts caught: ${conflicts || "none"}`);

  const waiting = data?.waiting_for_you || [];
  lines.push("", `Waiting for you: ${waiting.length || "nobody"}`);
  for (const a of waiting) lines.push(`  ${a.session}${a.machine ? ` on ${a.machine}` : ""}: ${a.task || "needs you"}`);

  const agents = data?.agents || [];
  lines.push("", `Agents: ${agents.length || "none active"}`);
  for (const a of agents) {
    const machine = a.machine ? `  on ${a.machine}` : "";
    lines.push(`  ${a.session}  ${a.state || "unknown"}${a.task ? `  ${a.task}` : ""}${tests(a.tests)}${machine}`);
    // Only offer a copyable command for a single, shell-safe argument.
    if (/^[a-zA-Z0-9][a-zA-Z0-9:_.-]*$/.test(a.session || "")) lines.push(`    ${cliCommand()} timeline ${a.session}`);
  }

  const spend = data?.spend || {};
  lines.push("", `Cost: $${(spend.total_usd || 0).toFixed(2)}`);
  for (const s of spend.by_agent || []) lines.push(`  ${s.agent_id}  $${s.usd.toFixed(2)}`);
  return lines;
}
