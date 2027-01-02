// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { historicalQuery } from "./local-search.js";

// Read the status before projecting a note down to the board's public fields.
// A correction can hide the previous row without mutating its metadata.
export function currentCodingLinks(note, query, now = Date.now()) {
  if (historicalQuery(query) || note.is_superseded || note.superseded_by || note.replaced_by ||
      note.merged_into || note.inactive_reason || ["planned", "cancelled"].includes(note.fact_status) ||
      (note.valid_from && !(Date.parse(note.valid_from) <= now)) ||
      (note.valid_until && !(Date.parse(note.valid_until) > now))) return [];
  return codingLinks(note.content);
}

// A projection of an already authorized result. Never follow a name to
// another memory or interpret recorded statements as current permissions.
const rules = [
  [" depends on ", "depends_on"],
  [" uses ", "uses"],
  [" implements ", "implements"],
  [" implemented by ", "implemented_by"],
  [" implemented ", "implemented_by", true],
  [" replaces ", "replaces"],
  [" contradicts ", "contradicts"],
  [" decided by ", "decided_by"],
  [" decided to use ", "decided_by", true],
  [" assigned to ", "assigned_to"],
  [" tested by ", "tested_by"],
  [" affects ", "affects"],
];

function endpoint(name) {
  if (name === "Claude Code" || name === "GitHub Actions") return true;
  return name.length <= 120 && /^(?:#[0-9]+|[A-Za-z_][A-Za-z0-9_.\/-]{0,119})$/.test(name) &&
    !name.includes("..") && !/[./]$/.test(name) &&
    !/^(?:it|they|he|she|we|i|this|that|someone|nobody|none|never|not|who|what|unknown)$/i.test(name);
}

// One whole assertion per line. Preserve spelling and line numbers. Refuse
// partial sentences, prose with ambiguous endpoints and example code blocks.
export function codingLinks(content) {
  if (typeof content !== "string" || content.includes("```") || content.includes("~~~")) return [];
  const links = [];
  const lines = content.split("\n", 64);
  for (let i = 0; i < lines.length && links.length < 8; i++) {
    const line = lines[i].trim().replace(/\.$/, "");
    if (line.length > 280 || /[^ -~]/.test(line)) continue;
    const lower = line.toLowerCase();
    for (const [phrase, relation, reverse] of rules) {
      const at = lower.indexOf(phrase);
      if (at < 0) continue;
      const a = line.slice(0, at), b = line.slice(at + phrase.length);
      if (!endpoint(a) || !endpoint(b) || a === b) continue;
      const [from, to] = reverse ? [b, a] : [a, b];
      links.push({ from, relation, to, line: String(i + 1) });
      break;
    }
  }
  return links;
}
