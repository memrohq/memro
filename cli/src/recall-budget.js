// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// At the 16-token minimum, keep the reason even if only a warning fits.
export function fitSearchBudget(rows, budget, { search_mode, fallback }, exceeded = false) {
  const meta = { ...(search_mode && { search_mode }), ...(fallback && { fallback }) };
  if (Buffer.byteLength(JSON.stringify({ results: [], budget_exceeded: true, ...meta })) > budget * 4) {
    delete meta.search_mode;
  }
  const extra = Object.keys(meta).length ? Buffer.byteLength(JSON.stringify(meta)) - 1 : 0;
  return { ...fitRecallBudget(rows, budget - extra / 4, exceeded), ...meta };
}

// Count the complete compact JSON, including attribution, escaping and commas.
// Never cut a fact in half: a later sentence may qualify or negate it.
export function fitRecallBudget(rows, budget, exceeded = false) {
  const results = [];
  const seen = new Set();
  let remaining = budget * 4 - Buffer.byteLength('{"results":[]}');
  const costs = [];
  for (const row of rows) {
    if (row.is_superseded || row.superseded_by) continue;
    const key = JSON.stringify([row.project_id || "", row.memory_type || "", row.saved_by || "",
      String(row.content).replace(/\r\n/g, "\n").split("\n").map(line => line.trimEnd()).join("\n")]);
    if (seen.has(key)) continue;
    const bytes = Buffer.byteLength(JSON.stringify(row));
    costs.push(bytes);
    seen.add(key);
    remaining -= bytes + (results.length ? 1 : 0);
    results.push(row);
  }
  if (!exceeded && remaining >= 0) return { results };

  // Only reserve the warning when something actually has to be omitted.
  remaining = budget * 4 - Buffer.byteLength('{"results":[],"budget_exceeded":true}');
  const kept = [];
  for (let i = 0; i < results.length; i++) {
    const bytes = costs[i] + (kept.length ? 1 : 0);
    if (bytes > remaining) continue;
    remaining -= bytes;
    kept.push(results[i]);
  }
  return { results: kept, budget_exceeded: true };
}
