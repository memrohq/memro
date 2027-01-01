// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// A PR notice is a change, not necessarily a distinct pull request.
export function summaryView(report) {
  const prs = (report.prs || []).filter(pr => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(pr.url));
  const waiting = new Set((report.waiting_for_you || []).map(row => row.session));
  const agents = new Map();
  // The API caps the recent list but can still return older live waiters.
  for (const row of [...(report.waiting_for_you || []), ...(report.agents || [])]) {
    agents.set(row.session, { ...row, waiting: waiting.has(row.session) });
  }
  return {
    agents: [...agents.values()], waiting: waiting.size, prs, changes: report.pr_count ?? prs.length,
    conflicts: Object.entries(report.conflicts || {}),
    counts: Object.entries(report.tasks?.counts || {}),
    problems: report.tasks?.problems || [],
  };
}

export function testResult(tests) {
  if (tests?.ok === true) return "Tests passed";
  if (tests?.ok === false) return "Tests failed" + (typeof tests.command === "string" ? " · " + tests.command : "");
  return "";
}
