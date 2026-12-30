// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-agy-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.MEMRO_HOME = home;
const { installHooks } = await import("../src/clients.js");

// Antigravity's parser wants hook objects directly under each event. The nested
// Claude Code shape failed with "command hook must specify 'command'", and then
// Antigravity loaded none of the file, so Memro never saw its agents.
test("Antigravity hooks are flat command objects under the named group", () => {
  const file = installHooks({ tool: "antigravity", scope: "user", cwd: home });
  assert.equal(file, path.join(home, ".gemini", "config", "hooks.json"));
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(config), ["memro-coordination"], "no other top-level keys, which Antigravity would read as groups");
  const events = config["memro-coordination"];
  assert.deepEqual(Object.keys(events).sort(), ["PostToolUse", "PreInvocation", "PreToolUse", "SessionStart", "Stop"]);
  for (const [event, entries] of Object.entries(events)) {
    assert.equal(entries.length, 1, event);
    const [entry] = entries;
    assert.equal(entry.type, "command", event);
    assert.match(entry.command, /memro-hook\.mjs" antigravity$/, event);
    assert.equal(typeof entry.timeout, "number", event);
    assert.equal(entry.hooks, undefined, `${event} must not use the nested shape`);
  }
  // Installing again keeps one entry per event.
  installHooks({ tool: "antigravity", scope: "user", cwd: home });
  const again = JSON.parse(fs.readFileSync(file, "utf8"))["memro-coordination"];
  for (const entries of Object.values(again)) assert.equal(entries.length, 1);
});

test("reinstalling replaces the old nested Memro entries and keeps other hooks", () => {
  const file = path.join(home, ".gemini", "config", "hooks.json");
  const old = { "hooks": [{ type: "command", command: `node "${home}/.memro/hooks/memro-hook.mjs" antigravity`, timeout: 10 }] };
  fs.writeFileSync(file, JSON.stringify({
    "memro-coordination": { SessionStart: [old], PreInvocation: [old], Stop: [old] },
    "someone-else": { Stop: [{ type: "command", command: "echo bye", timeout: 5 }] },
  }));
  installHooks({ tool: "antigravity", scope: "user", cwd: home });
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const [event, entries] of Object.entries(config["memro-coordination"])) {
    assert.equal(entries.length, 1, event);
    assert.equal(entries[0].hooks, undefined, `${event} still has the old nested entry`);
  }
  assert.deepEqual(config["someone-else"], { Stop: [{ type: "command", command: "echo bye", timeout: 5 }] });
});
