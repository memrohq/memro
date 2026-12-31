// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { spawnSync } from "./child.js";

// Keep Git arguments independent of memory text. Only parse diff headers.
// The child cannot inherit a provider token or a Git directory override.
const args = [
  "--no-pager", "--no-lazy-fetch", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false",
  "log", "-n", "64", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color",
  "--no-decorate", "--no-notes", "--no-show-signature", "--format=@%ct",
  "--diff-filter=MD", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/", "--",
];

function history(headOnly) {
  const argv = headOnly ? ["--no-pager","--no-lazy-fetch","rev-parse","--verify","HEAD"] : args;
  const {status, stdout} = spawnSync("git", argv, {
    timeout:250, maxBuffer:4*1024*1024, encoding:"utf8", stdio:["ignore","pipe","ignore"],
    env:{PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, GIT_TERMINAL_PROMPT:"0",
      GIT_OPTIONAL_LOCKS:"0", GIT_CONFIG_NOSYSTEM:"1"},
  });
  return status === 0 ? stdout : "";
}

export function parseChanges(log) {
  const index = new Map();
  let serial = 0, seconds = 0, path = "";
  function record(key, lines) {
    if (!index.has(key)) index.set(key, {path, edits:[]});
    const entry = index.get(key);
    if (entry.path !== path) entry.ambiguous = true;
    const prior = entry.edits.at(-1);
    if (prior?.serial === serial) prior.lines += lines;
    else entry.edits.push({serial, seconds, lines});
  }
  for (const line of log.split("\n")) {
    if (/^@\d+$/.test(line)) {
      serial++;
      seconds = Number(line.slice(1));
      path = "";
    } else if (line.startsWith("diff --git ")) {
      const names = line.startsWith("diff --git a/") ? line.slice(13).split(" b/") : [];
      path = names.length === 2 && names[0] === names[1] ? names[0] : "";
    } else if (path && seconds && line.startsWith("@@ ")) {
      const words = line.split(/\s+/);
      if (words[3] !== "@@") continue;
      const count = range => Number(range.split(",")[1] ?? 1);
      const lines = count(words[1]) + count(words[2]);
      record(path, lines);
      const symbol = words.slice(4).find(w => w.includes("("))?.split("(")[0];
      if (symbol) record(symbol+"()", lines);
    }
  }
  return index;
}

function warning(row, index) {
  const saved = Date.parse(row.created_at);
  if (!Number.isFinite(saved)) return;
  for (const word of row.content.split(/\s+/)) {
    const reference = word.replace(/^[`"'\[\],.:;!?]+|[`"'\[\],.:;!?]+$/g, "");
    const key = word.startsWith("`") && !/[.(]/.test(reference) ? reference+"()" : reference;
    const entry = index.get(key);
    if (!entry || entry.ambiguous) continue;
    let commits = 0, changed_lines = 0;
    for (const edit of entry.edits) {
      if (edit.seconds * 1000 <= saved) continue;
      commits++;
      changed_lines += edit.lines;
    }
    if (commits >= 3 && changed_lines >= 40) return {label:"may be stale", reference, commits, changed_lines};
  }
}

let cache;
export function markStale(found, project, budget, checkoutProject) {
  if (!project || !found.results?.length || process.env.MEMRO_STALE === "0" ||
      process.env.MEMRO_CONTEXT !== undefined) return found;
  try {
    const now = performance.now(), cwd = process.cwd();
    if (!cache || cache.cwd !== cwd || cache.until <= now) {
      const checkout = checkoutProject ? process.env.MEMRO_PROJECT || checkoutProject() : project;
      const head = checkout ? history(true) : "";
      if (head && cache?.cwd === cwd && cache.checkout === checkout && cache.head === head) {
        cache.until = now + 2000;
      } else {
        const log = head ? history(false) : "";
        cache = {cwd, checkout, until:now+2000, head:log ? head : "", index:parseChanges(log)};
      }
    }
    if (cache.checkout !== project || !cache.index.size) return found;
    const results = found.results.map(row => {
      const staleness = row.project_id === project && warning(row, cache.index);
      return staleness ? {...row, staleness} : row;
    });
    const marked = {...found, results};
    return budget && Buffer.byteLength(JSON.stringify(marked)) > budget*4 ? found : marked;
  } catch { return found; } // History is optional. Never fail a successful recall.
}
