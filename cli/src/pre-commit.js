// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { execFileSync } from "./child.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { brokenRules, coordinatorProven, resourceFor } from "./hook.js";
import { readLocal } from "./local.js";
import { senderOf } from "./cli.js";

function coverage(files, held, binary) {
  if (binary && path.isAbsolute(binary)) {
    try {
      const values = JSON.parse(execFileSync(binary, [], { input: JSON.stringify({ files, held }),
        env: { SystemRoot: process.env.SystemRoot }, encoding: "utf8", timeout: 2000, stdio: ["pipe", "pipe", "ignore"] }));
      if (Array.isArray(values) && values.length === files.length && values.every(x => typeof x === "boolean")) return values;
    } catch { /* Missing or incompatible binary. Use Node. */ }
  }
  return files.map(file => held.some(r => file === r || file.startsWith(r + "/")));
}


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
  const covered = coverage(files.map(file => resourceFor(file, cwd)), held, process.env.MEMRO_PRECOMMIT_BINARY);
  for (const [index, file] of files.entries()) {
    if (!covered[index]) issues.push("Missing active claim for " + JSON.stringify(file));
    if (!rules.length || file === rulesFile) continue;
    const patch = diff("--unified=0", "--", file).split("\n");
    const hunk = patch.findIndex(line => line.startsWith("@@ "));
    if (hunk < 0) continue;
    const added = patch.slice(hunk).filter(line => line.startsWith("+")).map(line => line.slice(1)).join("\n");
    for (const { term } of brokenRules(rules, added)) issues.push(JSON.stringify(file) + " adds forbidden term " + JSON.stringify(term));
  }
  return issues;
}

export async function preCommit({ cwd = process.cwd(), env = process.env, settings = readLocal(), request = fetch } = {}) {
  const session = env.MEMRO_SESSION_ID || senderOf(undefined, env);
  if (session === "user") throw Error("Set MEMRO_SESSION_ID to the session holding the staged files.");
  const { port, token } = settings;
  if (!settings.enabled || !Number.isInteger(port) || port <= 0 || port > 65535 || !token) throw Error("Start local coordination first.");
  const url = "http://127.0.0.1:" + port;
  const nonce = randomUUID();
  const health = await request(url + "/health?nonce=" + nonce, { redirect: "error", signal: AbortSignal.timeout(1500) });
  if (!health.ok || !coordinatorProven(await health.json(), token, nonce)) throw Error("Could not verify the local coordinator.");
  const response = await request(url + "/coordination/active", {
    headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw Error("Could not read local claims.");
  const { claims } = await response.json();
  return checkStaged({ cwd, session, claims });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const issues = await preCommit();
    for (const message of issues) console.error("Memro: " + message);
    if (issues.length) process.exitCode = 1;
  } catch (err) {
    console.error("Memro pre-commit check failed. " + err.message);
    process.exitCode = 1;
  }
}
