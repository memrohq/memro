// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { fitRecallBudget } from "../../src/recall-budget.js";
import { terms } from "../../src/local-search.js";

const bytes = value => Buffer.byteLength(JSON.stringify(value));
const roles = [
  [/\b(tests?|regression|suite)\b/i, /(?:[_.-](?:test|spec)|_test)\.|tests?\/|\bregression test\b/i],
  [/\b(imports?|calls?|depends?|caller|impact|changing|affected)\b/i, /\b(imports?|calls?|depends on|uses)\b/i],
  [/\b(why|decision|policy|reason|chose|before|history)\b/i, /\b(ADR[- ]?\d+|decision|because|chose)\b/i],
  [/\b(must|never|avoid|allowed|forbidden|prevent|cannot|safe|restriction)\b/i, /\b(never|must|do not|cannot|forbidden|unless)\b|^(?:verify|run|keep)\b/i],
  [/\b(handoffs?|disagree|conflict|reported)\b/i, /\b(handoff|reported|warned)\b/i],
];

export function score({ relevance, support, source, freshness, cost }) {
  return Math.floor((relevance + support + source + freshness) * 1024 / (128 + Math.min(cost, 128)));
}

// Preview only an isolated action in a repetitive checklist. Never truncate
// arbitrary prose, discard a different qualifier or manufacture a new fact.
function preview(row, wanted, budget) {
  if (bytes(row) + 40 <= budget * 4) return row;
  const lines = row.content.split(/\r?\n/);
  if (lines.length < 5 || !/^[\w ]+ checklist$/i.test(lines[0])) return row;
  const rest = lines.slice(1);
  const repeated = rest[0];
  if (!/^(Review|Read|Check) [\w ]+\.$/.test(repeated)) return row;
  const unique = rest.filter(line => line !== repeated);
  if (unique.length !== 1 || !/^(Run|Never|Do not|Verify|Keep) [\w ./-]+[.]$/.test(unique[0])) return row;
  const match = terms(unique[0]).filter(term => wanted.has(term) && term.length > 3);
  if (new Set(match).size < 2) return row;
  return { ...row, content: unique[0], excerpt: true, start_line: lines.indexOf(unique[0]) + 1 };
}

// Input must be the same already-authorized, time-filtered rows used by the
// control arm. No search, external lookup, gold IDs or reader calls here.
export function planPacking(query, ranked, budget, now, { diversify = true, previews = true } = {}) {
  const baseline = fitRecallBudget(ranked, budget);
  const requested = roles.filter(([ask]) => ask.test(query));
  if (!baseline.budget_exceeded || !requested.length) return { baseline, candidates: [] };
  const wanted = new Set(terms(query, { query: true }));
  const seen = new Set();
  const candidates = ranked.map((original, rank) => {
    const row = previews ? preview(original, wanted, budget) : original;
    const matched = requested.filter(([, re]) => re.test(row.content));
    const source = row.session_id || row.saved_by;
    const repeated = diversify && source && seen.has(source);
    if (source) seen.add(source);
    const age = now - Date.parse(row.created_at);
    const features = {
      relevance: Math.round(80 * (row.similarity || 0)) + Math.max(0, 40 - rank * 4),
      support: Math.min(200, matched.length * 100),
      source: (row.repo && row.revision ? 12 : 0) + (source && !repeated ? 12 : 0),
      freshness: age >= 0 && age < 90 * 86400000 ? 10 : 0,
      cost: Math.ceil(bytes(row) / 4),
    };
    return { row, rank, features, matched: diversify ? matched : [] };
  });
  return { baseline, candidates, multiple: /\b(both|all|two|tests|reports|handoffs)\b/i.test(query) };
}

export function assemble(plan, budget, scores = plan.candidates.map(c => score(c.features))) {
  const { candidates, baseline } = plan;
  if (!candidates.length) return baseline;
  if (scores.length !== candidates.length || !scores.every(Number.isSafeInteger)) throw Error("Invalid scores");
  // Preserve the first fitting direct hit, including when a short row
  // would otherwise displace it. Use the production JSON budget and dedup.
  const anchor = baseline.results[0];
  const ordered = candidates.slice().sort((a, b) =>
    Number(b.row.id === anchor?.id) - Number(a.row.id === anchor?.id) ||
    scores[b.rank] - scores[a.rank] || a.rank - b.rank);
  // A second test can be useful, but for a caller + test + decision
  // question give each requested role a chance before any repeats.
  const selected = [], deferred = [], covered = new Set();
  for (const candidate of ordered) {
    const { row, matched } = candidate;
    if (row.id === anchor?.id || matched.some(role => !covered.has(role))) {
      selected.push(row);
      for (const role of matched) covered.add(role);
    } else deferred.push(row);
  }
  const proposed = fitRecallBudget([...selected, ...deferred], budget, true);
  // If the budget forces a trade between equally relevant roles, keep
  // the original evidence. Two tests can be explicitly required together.
  function support(page) {
    const ids = new Set(page.results.map(row => row.id));
    const matches = candidates.filter(c => ids.has(c.row.id)).flatMap(c => c.matched);
    return plan.multiple ? matches.length : new Set(matches).size;
  }
  const kept = new Set(proposed.results.map(row => row.id));
  if (baseline.results.some(row => !kept.has(row.id)) && support(proposed) <= support(baseline)) return baseline;
  return proposed;
}

export function packContext(query, ranked, budget, now, options) {
  return assemble(planPacking(query, ranked, budget, now, options), budget);
}
