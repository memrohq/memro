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
  const order = budgetOrder(results);
  const ranked = selectRows(results, costs, remaining, false, order);
  if (ranked.sessions.size && results.some(row => row.session_id && !ranked.sessions.has(row.session_id))) {
    const spread = selectRows(results, costs, remaining, true, order);
    // A long row can crowd out several shorter ones. Prefer the original
    // ranking unless the alternative actually covers more sessions.
    if (spread.sessions.size > ranked.sessions.size) return spread.page;
  }
  return ranked.page;
}

// Anchor each band at its first eligible match. Comparing neighbors
// pairwise would let a chain of small gaps promote a distant result.
function budgetOrder(rows) {
  const order = rows.map((_, i) => i);
  const relevance = row => row.similarity ?? row.score;
  for (let i = 0; i < rows.length;) {
    const first = rows[i], base = relevance(first);
    let end = i + 1;
    while (end < rows.length && base > 0 && rows[end].project_id === first.project_id &&
      rows[end].project_scope === first.project_scope && relevance(rows[end]) >= base * 0.9 &&
      relevance(rows[end]) <= base) end++;
    const band = order.slice(i, end).sort((a, b) => (rows[b].importance ?? 2) - (rows[a].importance ?? 2));
    for (const index of band) order[i++] = index;
  }
  return order;
}

function selectRows(results, costs, remaining, diversify, order) {
  const sessions = new Set();
  const kept = new Set();
  const take = rank => {
    const i = order[rank];
    const bytes = costs[i] + (kept.size ? 1 : 0);
    if (bytes > remaining) return;
    remaining -= bytes;
    kept.add(i);
    if (results[i].session_id) sessions.add(results[i].session_id);
  };
  // Let rank 4 displace a repeat at rank 2, but never rank 50. Only
  // a fitting row covers a session. Emit selected rows in search order.
  const deferred = [];
  for (let i = 0; i < results.length; i++) {
    while (deferred.length && 2 * (deferred[0] + 1) < i + 1) take(deferred.shift());
    if (diversify && sessions.has(results[order[i]].session_id)) deferred.push(i);
    else take(i);
  }
  for (const i of deferred) take(i);
  return { sessions, page: { results: results.filter((_, i) => kept.has(i)), budget_exceeded: true } };
}
