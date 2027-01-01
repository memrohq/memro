// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import "../test-support/workspace-env.js";
import { isolateGit } from "../test-support/git-env.js";
import { execFileSync } from "../src/child.js";
import { installHookFiles } from "../src/clients.js";
import { projectSymbols, symbolStatus } from "../src/symbol-status.js";
import { renderAgents } from "../src/board.js";
import { createCoordinator } from "../src/local.js";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro status symbols "));
  const previous = process.env;
  const hooks = path.join(home, ".memro", "hooks");
  process.env = { ...previous, MEMRO_HOME: home, MEMRO_HOOKS_DIR: hooks, MEMRO_DISABLE_CONFLICT_SCAN: "1" };
  delete process.env.MEMRO_API_KEY;
  delete process.env.MEMRO_API_URL;
  t.after(() => {
    process.env = previous;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  isolateGit(home);
  fs.mkdirSync(hooks, { recursive: true });
  const prefs = path.join(home, ".memro", "local.json");
  fs.writeFileSync(prefs, '{"enabled":false}');
  return { home, hooks, prefs };
}

// The worker can miss its scan budget under load. The next prompt retries
// after the worker's lock expires. Always close the watcher on test timeout.
async function waitForSymbols(opts, home, prompt, signal) {
  const directory = path.join(home, ".memro", "symbols", "status-v11");
  fs.mkdirSync(directory, { recursive: true });
  const lock = path.join(directory, opts.mergeBase + "-" + opts.head + ".json.lock");
  while (!signal.aborted) {
    const ready = symbolStatus(opts);
    if (ready.changed_symbols) return ready;
    const retryAt = (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0) + 30_001;
    if (retryAt <= Date.now()) {
      await prompt("codex");
      continue;
    }
    await new Promise((resolve, reject) => {
      const watcher = fs.watch(directory, finish);
      const timer = setTimeout(finish, Math.max(1, retryAt - Date.now()));
      function finish() {
        clearTimeout(timer);
        watcher.close();
        signal.removeEventListener("abort", finish);
        resolve();
      }
      watcher.once("error", error => { reject(error); finish(); });
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted || symbolStatus(opts).changed_symbols) finish();
    });
  }
  signal.throwIfAborted();
}

test("projection keeps only names (old and new), kinds, contract flags and relative definition paths", () => {
  const fn = { name: "login", file: "auth\\login.ts", kind: "function", contract_changed: false,
    previous_file: "C:\\user\\login.ts", body: "never copy source", previous_name: "old", owner: "Class", parameters: "private arguments" };
  const use = { name: "login", file: "caller.ts", defined_in: "auth/login.ts", line: 200, spec: "secret comment" };
  const result = projectSymbols([fn, { ...fn, contract_changed: true }, { ...fn, name: "bad()" },
    ...["C:\\user\\x", "c:/user/x", "\\\\host\\share", "/tmp/file", "../escape", "a/../b", "folder\ncode"]
      .map(file => ({ ...fn, file }))], [use, use, { name: "other", file: "caller.ts" },
      { name: "fallback", defined_in: "C:/work/file" }, { name: "bad()" }]);
  assert.deepEqual(result, {
    changed_symbols: [{ name: "login", kind: "function", file: "auth/login.ts", contract_changed: true,
      changes: ["renamed to login"], previous_name: "old" }],
    used_symbols: [{ name: "login", file: "auth/login.ts" }, { name: "other" }, { name: "fallback" }],
    changed_symbols_dropped: 0, used_symbols_dropped: 0,
  });
});

test("a rename or move keeps the old name and path that other branches still use (#292)", () => {
  const row = { name: "grandTotal", kind: "function", file: "src/money.js", contract_changed: true };
  const only = (extra) => projectSymbols([{ ...row, ...extra }], []).changed_symbols[0];
  const renamed = only({ previous_name: "total", previous_file: "src/price.js" });
  assert.deepEqual(renamed, { ...row, changes: ["renamed to grandTotal"], previous_name: "total", previous_file: "src/price.js" });
  assert.deepEqual(only(renamed), renamed, "unchanged when read back from the cache");
  assert.deepEqual(only({ previous_name: "ghp_abcdefghijklmnopqrstu", previous_file: "/home/me/price.js" }), row, "secrets and absolute paths stay out");
});

test("independent caps count unique symbols dropped, including uses repeated on many lines", () => {
  const changed = Array.from({ length: 207 }, (_, i) =>
    ({ name: "item" + i, kind: "method", file: "src/api.go", contract_changed: i === 1 }));
  const used = Array.from({ length: 211 }, (_, i) => ({ name: "ref" + i, defined_in: "helpers.py" }));
  const result = projectSymbols(changed.concat(changed), used.concat(used));
  assert.equal(result.changed_symbols.length, 200);
  assert.equal(result.used_symbols.length, 200);
  assert.equal(result.changed_symbols_dropped, 7);
  assert.equal(result.used_symbols_dropped, 11);
  const board = status => renderAgents(new Map([["agent:one", { files: [], status: { resource: "agents/agent:one", status } }]]), Date.now());
  assert.match(board(result), /200 changed \(1 contract\), 200 used \(18 omitted\)/);
  assert.match(board(projectSymbols(changed.slice(0, 3), used.slice(0, 12))), /3 changed \(1 contract\), 12 used/);
  assert.doesNotMatch(board({ v: 1 }), /Symbols/);
});

test("a stalled worker never holds a hook open, coalesces concurrent misses and respects sharing", t => {
  const { home } = fixture(t);
  let starts = 0;
  const stalled = new Promise(() => {});
  const start = () => { starts++; return stalled; };
  const opts = { cwd: home, mergeBase: "a".repeat(40), head: "b".repeat(40), shared: true, start };
  assert.deepEqual(symbolStatus({ ...opts, shared: false }), {});
  assert.equal(starts, 0);
  // A synchronous empty result while the worker is still pending proves the
  // hook does not wait for it, independent of filesystem latency on CI.
  assert.deepEqual(symbolStatus(opts), {});
  assert.equal(starts, 1);
  const lock = path.join(home, ".memro", "symbols", "status-v11", opts.mergeBase + "-" + opts.head + ".json.lock");
  const created = fs.statSync(lock).mtimeMs;
  let now = created + 29_999;
  t.mock.method(Date, "now", () => now);
  assert.deepEqual(symbolStatus(opts), {});
  assert.equal(starts, 1);
  now = created + 30_001;
  assert.deepEqual(symbolStatus(opts), {});
  assert.equal(starts, 2);
  assert.deepEqual(symbolStatus({ ...opts, head: opts.mergeBase }), projectSymbols([], []));
  assert.equal(starts, 2);
});

test("local coordinator preserves v1 symbols on active and historical sync and strips them in private mode", () => {
  const fields = projectSymbols([{ name: "run", kind: "function", file: "run.js", contract_changed: true }],
    [{ name: "work", defined_in: "lib.js" }]);
  fields.symbol_snapshot = "c".repeat(32);
  for (const shareIntents of [true, false]) {
    const c = createCoordinator({ shareIntents });
    const claim = { resource: "agents/codex:one", session_id: "codex:one", status: { v: 1, state: "working", ...fields } };
    c.routes["POST /coordination/claim"](claim);
    const active = c.syncPayload("machine").payload.leases[0].status;
    c.routes["POST /coordination/claim"]({ ...claim, status: { ...claim.status, state: "finished" } });
    c.routes["POST /coordination/release"]({ ...claim, status: "completed" });
    const history = c.syncPayload("machine").payload.history[0].status;
    for (const item of [active, history]) {
      assert.equal(item.v, 1);
      for (const key of Object.keys(fields)) assert.deepEqual(item[key], shareIntents ? fields[key] : undefined);
    }
  }
});

const standard = { hook_event_name: "UserPromptSubmit", session_id: "sample01", prompt: "Check it" };
const events = {
  "claude-code": standard,
  codex: standard,
  opencode: { ...standard, session_id: "ses_abcdefghijklmnop" },
  "gemini-cli": { ...standard, hook_event_name: "BeforeAgent" },
  cursor: { hook_event_name: "beforeSubmitPrompt", conversation_id: "sample01", prompt: "Check it" },
  antigravity: { hookEventName: "PreInvocation", conversationId: "sample01", lastUserInput: "Check it" },
  vscode: standard,
  windsurf: { agent_action_name: "pre_user_prompt", trajectory_id: "sample01", tool_info: { user_prompt: "Check it" } },
};

test("installed worker follows the tracked base, then all eight adapters publish the pinned result", { timeout: 180_000 }, async t => {
  const { home, hooks, prefs } = fixture(t);
  fs.writeFileSync(path.join(home, "package.json"), '{"type":"module"}');
  // A timed-out Git probe caches an empty snapshot for 30 seconds. Give the
  // real Git probes in this fixture time to finish before testing the worker.
  installHookFiles(hooks);
  fs.renameSync(path.join(hooks, "child.js"), path.join(hooks, "real-child.js"));
  fs.writeFileSync(path.join(hooks, "child.js"), `
    export * from "./real-child.js";
    import { execFile as run } from "./real-child.js";
    export const execFile = (file, args, options, callback) =>
      run(file, args, file === "git" ? { ...options, timeout: 10_000 } : options, callback);
  `);
  const installed = await import(pathToFileURL(path.join(hooks, "memro-hook.mjs")).href);
  const cwd = path.join(home, "repo");
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env }, timeout: 5000 }).trim();
  const commit = name => { git("add", "-A"); git("commit", "-qm", name); return git("rev-parse", "HEAD"); };
  git("init", "-q", "-b", "main");
  git("commit", "-qm", "initial", "--allow-empty");
  git("switch", "-qc", "parent");
  fs.writeFileSync(path.join(cwd, "auth.ts"), "export function login() { return true; }\n");
  const mergeBase = commit("parent");
  git("switch", "-qc", "feature");
  git("config", "branch.feature.memro.base", "parent");
  fs.writeFileSync(path.join(cwd, "caller.ts"), 'import { login } from "./auth";\nexport function session() { return login(); }\n');
  const head = commit("caller");
  const claims = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.endsWith("/coordination/claim")) {
      const data = JSON.parse(options.body);
      if (data.status) claims.push(data.status);
    }
    return { ok: true, json: async () => ({ granted: true, claims: [], intents: [] }) };
  });
  async function prompt(tool) {
    const count = claims.length;
    await installed.run({ cwd, ...events[tool] }, { api: "https://example.invalid" }, tool);
    await installed.flushReports();
    assert.ok(claims.length > count, tool);
    return claims.at(-1);
  }
  const cold = await prompt("codex");
  assert.ok(cold.changed_files.some(row => row.path.endsWith("caller.ts")));
  assert.equal(cold.changed_symbols, undefined);
  const opts = { cwd, mergeBase, head, shared: true, start: null };
  const warm = await waitForSymbols(opts, home, prompt, t.signal);
  assert.equal(warm.changed_symbols.length, 1);
  const [{ contract_id, ...published }] = warm.changed_symbols;
  assert.match(contract_id, /^[a-f0-9]{32}$/);
  assert.deepEqual([published], [{ name: "session", kind: "function", file: "caller.ts", contract_changed: true }]);
  assert.match(warm.symbol_snapshot, /^[a-f0-9]{32}$/);
  assert.ok(!head.includes(warm.symbol_snapshot));
  assert.deepEqual(warm.used_symbols, [{ name: "login", file: "auth.ts" }]);
  assert.deepEqual(symbolStatus({ ...opts, head: "f".repeat(40) }), {});
  for (const tool of Object.keys(events)) {
    const status = await prompt(tool);
    assert.equal(status.v, 1);
    for (const key of Object.keys(warm)) assert.deepEqual(status[key], warm[key], tool + " " + key);
  }
  // A commit during the 30-second file-cache window must not reuse old symbols.
  fs.writeFileSync(path.join(cwd, "caller.ts"), "export function replacement() { return 1; }\n");
  const nextHead = commit("replace caller");
  const prior = claims.length;
  await installed.run({ cwd, session_id: "sample01", hook_event_name: "PostToolUse", tool_name: "exec_command",
    tool_input: { cmd: "git commit -m replacement" }, exit_code: 0 }, { api: "https://example.invalid" }, "codex");
  await installed.flushReports();
  assert.ok(claims.length > prior);
  assert.equal(claims.at(-1).changed_symbols, undefined);
  const next = { ...opts, head: nextHead };
  await waitForSymbols(next, home, prompt, t.signal);
  const replacement = await prompt("codex");
  assert.equal(replacement.changed_symbols[0].name, "replacement");
  assert.notEqual(replacement.symbol_snapshot, warm.symbol_snapshot);
  fs.writeFileSync(prefs, '{"enabled":false,"share_intents":false}');
  const priv = await prompt("codex");
  assert.equal(priv.changed_files, undefined);
  for (const key of Object.keys(warm)) assert.equal(priv[key], undefined);
  fs.writeFileSync(prefs, "{");
  assert.equal((await prompt("codex")).changed_symbols, undefined);
});

test("a shared declaration keeps its digest through body edits and cache projection", async () => {
  const { symbolsInFile } = await import("../src/symbols.js");
  const row = (type, body) => symbolsInFile({ file: "lib.go",
    after: `package lib\nfunc (r *Reader) Load(value ${type}) error { ${body} }\n` })[0];
  const original = row("string", "return nil");
  const projected = projectSymbols([original], []).changed_symbols[0];
  assert.match(projected.contract_id, /^[0-9a-f]{32}$/);
  assert.equal(projected.contract_id, row("string", "panic(0)").contract_id);
  assert.notEqual(projected.contract_id, row("int", "return nil").contract_id);
  assert.deepEqual(projectSymbols([projected], []).changed_symbols[0], projected);
  assert.doesNotMatch(JSON.stringify(projected), /Reader|value|string|return nil/);
  for (const bad of ["source", 123, {}, undefined]) {
    assert.equal(projectSymbols([{ ...original, contract_id: bad }], []).changed_symbols[0].contract_id, undefined);
  }
  const other = { ...original, contract_id: "b".repeat(32) };
  assert.equal(projectSymbols([original, other, original], []).changed_symbols[0].contract_id, undefined);
});

test("a renamed receiver still warns when another method shares either name", () => {
  const method = (name, extra = {}) => ({ name, file: "lib/lib.go", kind: "method",
    contract_changed: true, contract_id: "a".repeat(32), ...extra });
  const renamed = method("Save", { previous_name: "Load", contract_id: undefined });
  const moved = method("Load", { file: "new/lib.go", previous_file: "lib/lib.go", contract_id: undefined });
  for (const changes of [
    [method("Load"), renamed, method("Save")],
    [method("Save"), renamed, method("Load")],
    [method("Load"), moved, method("Load", { file: "new/lib.go" })],
  ]) {
    const { changed_symbols: rows } = projectSymbols(changes, []);
    assert.equal(rows.find(r => r.file === "lib/lib.go" && r.name === "Load").contract_id, undefined);
    assert.ok(rows.some(r => r.previous_name === "Load" || r.previous_file === "lib/lib.go"));
    assert.deepEqual(projectSymbols(rows, []).changed_symbols, rows);
  }
  const capped = projectSymbols([method("Load"), ...Array.from({ length: 199 }, (_, i) => method("f" + i)), renamed], []);
  assert.equal(capped.changed_symbols_dropped, 1);
  assert.equal(capped.changed_symbols[0].contract_id, undefined);
});

test("different declaration kinds invalidate shared IDs before the status limit", () => {
  const row = (name, kind) => ({ name, kind, file: "a.ts", contract_changed: true, contract_id: "a".repeat(32) });
  const filler = Array.from({ length: 199 }, (_, i) => row("f" + i, "function"));
  for (const [a, b] of [["class", "interface"], ["interface", "class"]]) {
    const { changed_symbols: rows, changed_symbols_dropped } = projectSymbols([row("X", a), ...filler, row("X", b)], []);
    assert.equal(changed_symbols_dropped, 1);
    assert.equal(rows[0].contract_id, undefined);
    assert.equal(rows[1].contract_id, "a".repeat(32));
    assert.deepEqual(projectSymbols(rows, []).changed_symbols, rows);
  }
});
