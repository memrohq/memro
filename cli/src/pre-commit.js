// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { execFileSync } from "./child.js";
import { brokenRules, resourceFor } from "./hook.js";

export function checkStaged({ cwd, session, claims, now = Date.now() }) {
  const git = (...args) => execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
  });
  const diff = (...args) => git("diff", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", ...args);
  const files = diff("--name-only", "-z").split("\0").filter(Boolean);
  const held = claims.filter(c => c.session_id === session && !c.machine && !c.released_at &&
    Date.parse(c.expires_at) > now && c.resource).map(c => c.resource);
  const issues = [];
  const rulesFile = ".memro/rules.md";
  const text = git("ls-files", "--stage", "--", rulesFile) ? git("show", ":" + rulesFile) : "";
  const rules = text.split(/\r?\n/).filter(line => line.startsWith("- ")).map(line => line.slice(2));
  for (const file of files) {
    const key = resourceFor(file, cwd);
    if (!held.some(r => key === r || key.startsWith(r + "/"))) issues.push("Missing active claim for " + JSON.stringify(file));
    if (!rules.length || file === rulesFile) continue;
    const added = diff("--unified=0", "--", file).split("\n").filter(line => line.startsWith("+") && !line.startsWith("+++ ")).map(line => line.slice(1)).join("\n");
    for (const { term } of brokenRules(rules, added)) issues.push(JSON.stringify(file) + " adds forbidden term " + JSON.stringify(term));
  }
  return issues;
}
