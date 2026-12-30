// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Run from the repo root. Pass a different checkout's cli/src/hook.js to
// compare the exact same prompt sequence. No account or live agent required.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-briefing-"));
process.env.MEMRO_HOME = home;
try {
  const { briefing } = await import(process.argv[2] ? pathToFileURL(path.resolve(process.argv[2])) : "../src/hook.js");
  const peers = ["claude-code:01234567", "codex:ab1234567890"];
  const claims = peers.flatMap((session_id, i) => [
    { session_id, resource: "agents/" + session_id, reason: "working · repo — reviewing the login flow and adding tests" },
    { session_id, resource: "repo/src/agent" + i + ".js" },
  ]);
  const titles = peers.map((session, i) => ({ session, repo: "repo", title: i ? "Test login" : "Review login" }));
  const ask = (prompt = "continue") => briefing(claims, "codex:me", "repo", prompt, { cfg: {}, titles }) || "";
  const first = ask(), unchanged = ask();
  claims[0].reason = "waiting_for_you · repo — reviewing the login flow and adding tests";
  const changed = ask(), conflict = ask("fix agent0.js"), repeatConflict = ask("fix agent0.js");
  console.log(JSON.stringify({ first, unchanged, changed, conflict, repeatConflict }));
} finally { fs.rmSync(home, { recursive: true, force: true }); }
