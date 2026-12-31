// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { fitRecallBudget } from "./recall-budget.js";

// Local, optional, after access checks. No I/O, remote inference or authority
// to change a permission. Keep these decisions aligned with blood/context.
const tokens = text => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
const filler = tokens("a an the and or in on of to by for from with about can we i me my our please do does you how when where what why is are it this that build make create add show tell use");
const negative = tokens("never not no dont without skip exclude avoid");
const permitted = new Set(["fact", "private", "public"]);

export function planContext({ query, project, audience, notes }) {
  const words = tokens(query.replace(/['’]/g, ""));
  const negated = [...words].some(word => negative.has(word));
  const wanted = [...words].filter(word => !filler.has(word) && !negative.has(word));
  const seen = new Set();
  return notes.map(({ text, tag, project: scope }) => {
    if (scope !== "" && scope !== project) return "scope";
    if (tag === "superseded" || tag === "stale") return tag;
    if (tag === "constraint") return "shadow";
    if (!permitted.has(tag)) return "untrusted";
    if (audience !== "private" && (audience !== "public" || tag !== "public")) return "audience";
    // Abstain on a negative request rather than mistaking a forbidden
    // action for the task. Explicit history search remains available.
    if (negated) return "negated";
    const terms = tokens(text.replace(/['’]/g, ""));
    if (!wanted.length || wanted.filter(word => terms.has(word)).length < Math.min(2, wanted.length)) return "unrelated";
    if (seen.has(text)) return "duplicate";
    seen.add(text);
    return "active";
  });
}

// Only the trusted profile, never memory text, tool arguments, or a record's
// self-reported type, may designate a note as safe for a public audience.
export function selectContext(rows, query, project, policy) {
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
  return admitted.flatMap(({ id, content }, i) => plan[i] === "active" ? [{ id, content }] : []);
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
    const rows = selectContext(found.results, args.query, project, after);
    return fitRecallBudget(rows.slice(0, args.limit ?? (lite ? 3 : 10)), Math.min(300, args.token_budget ?? 300));
  } catch {
    // Do not return an exception containing note text, or retry unfiltered.
    return { results: [] };
  }
}

// Local policy applies only to the local owner's plain records. Do not
// interpret imported team, sensitivity or identity fields as permission.
// Check metadata before reading text or invoking any ranking function.
const localFields = new Set(["id", "content", "memory_type", "project_id", "saved_by", "saved_via", "session_id", "created_at"]);
export function rankPermitted(rows, request, policy, rank) {
  if (typeof request?.query !== "string" || !request.query.trim() || request.query.length > 10000 ||
      typeof policy?.project !== "string" || policy.project !== request.project_id ||
      !["public", "private"].includes(policy.audience) || !policy.labels ||
      typeof policy.labels !== "object" || Array.isArray(policy.labels)) return [];
  const allowed = rows.filter(row => {
    if (!row || typeof row.id !== "string" || !row.id ||
        (row.project_id !== "" && row.project_id !== policy.project) ||
        !Object.hasOwn(policy.labels, row.id)) return false;
    const label = policy.labels[row.id];
    return permitted.has(label) && (policy.audience === "private" || label === "public") &&
      Object.keys(row).every(key => localFields.has(key)) && typeof row.content === "string";
  });
  return rank(allowed, request.query).map(({ id, content, project_id }) => ({ id, content, project_id }));
}
