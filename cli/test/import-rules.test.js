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

test("offline connect uses the saved project and requires explicit import", async t => {
  const { createServer } = await import("node:http");
  const { fileURLToPath } = await import("node:url");
  const { promisify } = await import("node:util");
  const { execFile } = await import("node:child_process");
  const run = promisify(execFile);
  const { home, root, put } = fixture(t);
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
    MEMRO_HOME: home, MEMRO_KEYCHAIN: "off", MEMRO_DISABLE_AUTO_UPDATE: "1", XDG_CONFIG_HOME: home, APPDATA: home,
    MEMRO_IMPORT_RULES_BINARY: process.env.MEMRO_IMPORT_RULES_BINARY || path.join(home, "missing") };
  const opts = { cwd: root, env };
  await run("git", ["init", "-q"], opts);
  put("AGENTS.md", "- Run tests before pushing.");
  const saved = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    if (req.url === "/memory") saved.push(JSON.parse(raw));
    res.end(JSON.stringify({ ok: true, id: "confirmed" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const dir = path.join(home, ".memro");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "credentials.json"), '{"mode":"local"}');
  fs.writeFileSync(path.join(dir, "local.json"), JSON.stringify({ port: server.address().port, token: "fixture" }));
  const args = [fileURLToPath(new URL("../bin/memro.js", import.meta.url)), "connect", "--offline", "--yes",
    "--client", "codex", "--no-hooks", "--no-instructions"];
  await run(process.execPath, args, opts);
  assert.equal(saved.length, 0);
  for (let i = 0; i < 2; i++) await run(process.execPath, [...args, "--import-rules"], opts);
  assert.equal(saved.length, 1);
  assert.ok(saved[0].project_id);
  assert.equal(saved[0].content, "Run tests before pushing.");
});
