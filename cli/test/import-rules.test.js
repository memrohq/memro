// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { importRules } from "../src/import-rules.js";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-import-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(home, "repo");
  fs.mkdirSync(root);
  const put = (name, value) => fs.writeFileSync(path.join(root, name), value);
  const calls = [];
  const run = opts => importRules({ root, home, project: "repo", destination: "local", save: async row => {
    calls.push(row);
    return { id: "saved" };
  }, ...opts });
  return { home, root, put, run, calls };
}

test("imports project bullets once, skipping examples, credentials and Memro's own instructions", async t => {
  const { put, run, calls } = fixture(t);
  put("AGENTS.md", "# Rules\n- Use pnpm.\n~~~sh\n- example\n~~~\n<!-- memro:start -->\n- injected\n<!-- memro:end -->\n- TOKEN=examplevalue");
  put("CLAUDE.md", "* Use pnpm.\r\n- Test first.");
  assert.equal(await run(), 2);
  assert.equal(await run(), 0);
  assert.deepEqual(calls.map(row => row.content), ["Use pnpm.", "Test first."]);
  assert.ok(calls.every(row => row.project_id === "repo" && row.memory_type === "procedural"));
});

test("a partial save retries only the missing receipt and never writes globally", async t => {
  const { put, run, calls } = fixture(t);
  put("AGENTS.md", "- First\n- Second");
  assert.equal(await run({ project: "" }), 0);
  let n = 0;
  await assert.rejects(run({ save: async () => ++n === 1 ? { id: "ok" } : {} }), /confirm/);
  assert.equal(await run(), 1);
  assert.equal(calls[0].content, "Second");
});

test("linked and oversized files are skipped", async t => {
  const { put, root, run } = fixture(t);
  put("CLAUDE.md", "- " + "x".repeat(70000));
  put("outside", "- Private");
  fs.linkSync(path.join(root, "outside"), path.join(root, "AGENTS.md"));
  assert.equal(await run(), 0);
});
