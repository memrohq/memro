// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

const labels = {
  stale_block_pct: ["Blocks with a quiet holder", "%"],
  warning_ms: ["Warning delivery · p95", " ms"],
  recovery_ms: ["Task recovery · p95", " ms"],
  lost_attempt: ["Expired task attempts", ""],
  overlap_override: ["Task overlaps accepted", ""],
};

export function healthCharts(series, dates) {
  const rows = new Map(Object.entries(labels));
  const samples = new Map();
  for (const row of series || []) {
    if (!dates.includes(row.day) || !Number.isFinite(row.value)) continue;
    if (row.metric.startsWith("hook/")) rows.set(row.metric, [row.metric.slice(5).replace("/", " · ") + " · p95", " ms"]);
    samples.set(row.metric + "/" + row.day, row);
  }
  return [...rows].map(([id, [label, unit]]) => {
    const points = dates.map(day => samples.get(id + "/" + day));
    const last = points.filter(Boolean).at(-1);
    const max = unit === "%" ? 100 : Math.max(1, ...points.map(p => p?.value ?? 0));
    return { id, label, unit, points, max, last };
  });
}

export function timelineUrl(session) {
  return "/coordination/timeline?session=" + encodeURIComponent(session) + "&limit=100";
}

export function searchReason(hit) {
  return [
    hit.project_scope === "project" ? "Project" : hit.project_scope === "global" ? "Global" : "Scope unavailable",
    Number.isFinite(hit.score) && "Score " + hit.score.toFixed(3),
    Number.isFinite(hit.similarity) && "Similarity " + hit.similarity.toFixed(2),
    hit.matched?.length && "Matched " + hit.matched.join(", "),
  ].filter(Boolean).join(" · ");
}

// Synced presence can name a holder without conveying a lease expiry.
export function fileOwners(claims, now = Date.now()) {
  const live = claims.filter(c => !c.released_at && !(Date.parse(c.expires_at) <= now));
  const machines = new Map(live.filter(c => c.resource.startsWith("agents/") && c.status?.machine)
    .map(c => [c.session_id, c.status.machine]));
  return live.filter(c => !/^(agents|plans|inbox)\//.test(c.resource)).map(c => ({
    path: c.resource, agent: c.agent, session: c.session_id,
    machine: c.machine || machines.get(c.session_id) || "unknown machine",
    expiry: Number.isFinite(Date.parse(c.expires_at)) ? c.expires_at : null,
  }));
}
