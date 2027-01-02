// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { fitRecallBudget } from "./recall-budget.js";

// Local, optional, after access checks. No I/O, remote inference or authority
// to change a permission. Keep these decisions aligned with blood/context.
const wordsOf = text => text.toLowerCase().replace(/['’]/g, "").match(/[\p{L}\p{N}]+/gu) || [];
const tokens = text => new Set(wordsOf(text));
const quantities = /^[0-9]+$/;
const videoTerms = tokens("clips videos");
const filler = tokens("a an the and or in on of to by for from with about can we i me my our please do does you how when where what why is are it this that build make create add show tell use");
const negative = tokens("never not no dont without skip exclude avoid");
const permitted = new Set(["fact", "private", "public"]);

export function planContext({ query, project, audience, notes }) {
  const words = wordsOf(query);
  const negated = words.some(word => negative.has(word));
  const cut = words.indexOf("without");
  const task = cut < 0 ? words : words.slice(0, cut);
  const numbers = task.filter(word => quantities.test(word));
  // A quantity precedes a plural artifact, optionally with one modifier
  // ("500 promo clips"). Keep singular terms and trailing issue IDs literal.
  const batch = task.some((word, i) => videoTerms.has(word) &&
    (quantities.test(task[i - 1]) || quantities.test(task[i - 2])));
  const subject = word => batch && videoTerms.has(word) ? "videos" : word;
  const wanted = [...new Set(task.filter(word => !filler.has(word) && !negative.has(word)).map(subject))];
  const required = wanted.length >= 5 ? 3 : Math.min(2, wanted.length);
  // A narrow exception for a prerequisite. Only accept a note whose final
  // clause names the exact excluded step, with the task in its prefix.
  const before = cut > 0 && cut + 2 < words.length && words[cut + 1].endsWith("ing") && wanted.length >= 2 &&
    words.filter(word => negative.has(word)).length === 1 ?
    " before " + words.slice(cut + 1).join(" ") : "";
  const seen = new Set();
  return notes.map(({ text, tag, project: scope }) => {
    if (scope !== "" && scope !== project) return "scope";
    if (tag === "superseded" || tag === "stale") return tag;
    if (tag === "constraint") return "shadow";
    if (!permitted.has(tag)) return "untrusted";
    if (audience !== "private" && (audience !== "public" || tag !== "public")) return "audience";
    if (negated && !before) return "negated";
    let body = wordsOf(text);
    if (negated) {
      const line = body.join(" ");
      if (!line.endsWith(before) || body.some(word => negative.has(word))) return "negated";
      body = line.slice(0, -before.length).split(" ");
      if (body.includes(words[cut + 1])) return "negated";
    }
    const terms = new Set(body.map(subject));
    if (!wanted.length || numbers.some(word => !terms.has(word)) ||
        wanted.filter(word => terms.has(word)).length < required) return negated ? "negated" : "unrelated";
    if (seen.has(text)) return "duplicate";
    seen.add(text);
    return "active";
  });
}

// Only the trusted profile, never memory text, tool arguments, or a record's
// self-reported type, may designate a note as safe for a public audience.
export function selectContext(rows, query, project, policy, omitted) {
  if (!Array.isArray(rows) || !["private", "public"].includes(policy?.audience) || !policy.labels ||
      typeof policy.labels !== "object" || Array.isArray(policy.labels)) return [];
  const admitted = rows.filter(m => typeof m?.id === "string" && m.id && typeof m.content === "string" &&
    (m.project_id === project || m.project_id === "")).slice(0, 20);
  const notes = admitted.map(m => ({
    text: m.content, project: m.project_id,
    tag: m.is_superseded || m.superseded_by || m.replaced_by ? "superseded" :
      m.stale || m.inactive_reason ? "stale" :
      Object.hasOwn(policy.labels, m.id) ? policy.labels[m.id] : "untrusted",
  }));
  const plan = planContext({ query, project, notes, audience: policy.audience });
  if (omitted) {
    for (const reason of plan) if (Object.hasOwn(omitted, reason)) omitted[reason]++;
  }
  return admitted.flatMap(({ id, content }, i) => plan[i] === "active" ? [{ id, content }] : []);
}

function contextPage(rows, query, policy, args, lite, omitted) {
  const active = selectContext(rows, query, policy.project, policy, omitted);
  const page = fitRecallBudget(active.slice(0, args.limit ?? (lite ? 3 : 10)), Math.min(300, args.token_budget ?? 300));
  if (omitted) omitted.limited = active.length - page.results.length;
  return page;
}

// Preview full MCP defaults. Only summarize decisions on already admitted
// candidates. Never send the browser the candidate list or policy labels.
export function previewContext(rows, query, policy) {
  const omitted = { unrelated: 0, negated: 0, duplicate: 0, limited: 0 };
  const { results } = contextPage(rows, query, policy, {}, false, omitted);
  return { results, omitted };
}

// Read the trusted local profile on both sides of the asynchronous search.
// Neither a change of project nor a revocation in flight may leak old access.
export async function filteredRecall(args, lite, readPolicy, search) {
  try {
    const before = readPolicy();
    const project = before?.project;
    if (typeof project !== "string" || project.length > 200 || project !== project.trim() ||
        (args.project_id !== undefined && args.project_id !== project) ||
        !["private", "public"].includes(before.audience) || !before.labels ||
        typeof before.labels !== "object" || Array.isArray(before.labels)) return { results: [] };
    const snapshot = JSON.stringify(before);
    const found = await search(project);
    const after = readPolicy();
    if (snapshot !== JSON.stringify(after)) return { results: [] };
    return contextPage(found.results, args.query, after, args, lite);
  } catch {
    // Do not return an exception containing note text, or retry unfiltered.
    return { results: [] };
  }
}

// Local policy applies only to the local owner's plain records. Do not
// interpret imported team, sensitivity or identity fields as permission.
// Check metadata before reading text or invoking any ranking function.
const localFields = new Set(["id", "importance", "importance_reason", "save_id", "content", "memory_type", "project_id", "saved_by", "saved_via", "session_id", "created_at"]);
export function rankPermitted(rows, request, policy, rank) {
  if (typeof request?.query !== "string" || !request.query.trim() || request.query.length > 10000 ||
      typeof policy?.project !== "string" || policy.project !== request.project_id ||
      !["public", "private"].includes(policy.audience) || !policy.labels ||
      typeof policy.labels !== "object" || Array.isArray(policy.labels)) return [];
  const allowed = [];
  for (const row of rows) {
    if (!row || typeof row.id !== "string" || !row.id ||
        (row.project_id !== "" && row.project_id !== policy.project) ||
        !Object.hasOwn(policy.labels, row.id)) continue;
    const label = policy.labels[row.id];
    if (!permitted.has(label) || (policy.audience === "public" && label !== "public") ||
        !Object.keys(row).every(key => localFields.has(key))) continue;
    // The retry key is local bookkeeping. Only the note id can carry a label.
    if (Object.hasOwn(row, "save_id") && (typeof row.save_id !== "string" ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(row.save_id))) continue;
    if (typeof row.content !== "string") continue;
    const { save_id, ...note } = row;
    allowed.push(note);
  }
  return rank(allowed, request.query).map(({ id, content, project_id }) => ({ id, content, project_id }));
}
