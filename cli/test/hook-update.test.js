// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { stopCoordinator } from "../test-support/coordinator.js";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import "../test-support/workspace-env.js";
import { execFile } from "../src/child.js";
import { autoUpdateHooks, HOOK_FILE, installHookFiles, installHooks } from "../src/clients.js";
import { expectedHookVersion, readHookVersion, shouldReplaceHook } from "../src/hook-version.js";
import { localFile, readLocal, serve } from "../src/local.js";

const older = "0.0.1+aaaaaaaaaaaa";
const newer = "999.1.0+bbbbbbbbbbbb";
const cli = fileURLToPath(new URL("../", import.meta.url));

function fixture(t, version = older, beforeRemove) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro upgrade "));
  const previous = process.env;
  process.env = { ...previous, MEMRO_HOME: home, MEMRO_DISABLE_CONFLICT_SCAN: "1" };
  for (const key of ["MEMRO_API_KEY", "MEMRO_API_URL", "MEMRO_LOCAL_PORT",
    "MEMRO_AUTO_UPDATE", "MEMRO_DISABLE_AUTO_UPDATE"]) delete process.env[key];
  t.after(async () => {
    // Windows locks the replacement's working directory until it exits.
    await beforeRemove?.();
    process.env = previous;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const hooks = path.dirname(HOOK_FILE());
  const stamp = path.join(hooks, "hook-version.json");
  fs.mkdirSync(path.dirname(localFile()), { recursive: true });
  fs.writeFileSync(localFile(), '{"enabled":true}');
  fs.writeFileSync(path.join(home, "package.json"), '{"type":"module"}');
  if (version) {
    installHookFiles(hooks);
    fs.writeFileSync(stamp, JSON.stringify({ hook: version }));
  }
  const saved = () => JSON.parse(fs.readFileSync(path.join(home, ".memro", "local-state.json")));
  return { home, hooks, stamp, saved };
}

function run(args) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" };
    execFile(process.execPath, args, { cwd: cli, env, timeout: 10000 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout.trim()));
  });
}

async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return;
    await sleep(25);
  }
  assert.fail("coordinator did not restart");
}

test("CLI upgrades an existing runtime without editing client settings or registering new clients", async (t) => {
  const { home, hooks, stamp } = fixture(t, null);
  assert.equal(autoUpdateHooks(), false);
  assert.equal(fs.existsSync(hooks), false);
  fs.mkdirSync(hooks);
  fs.writeFileSync(HOOK_FILE(), "legacy unstamped hook");
  const configs = [".claude/settings.json", ".codex/hooks.json", ".codex/config.toml"].map(name => path.join(home, name));
  for (const file of configs) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "user edits");
  }
  await run(["bin/memro.js", "--help"]);
  assert.equal(readHookVersion(), expectedHookVersion());
  assert.ok(fs.existsSync(path.join(hooks, "memro-local.mjs")));
  assert.equal(expectedHookVersion(fs.readFileSync(HOOK_FILE())), readHookVersion());
  for (const file of configs) assert.equal(fs.readFileSync(file, "utf8"), "user edits");
  const before = fs.statSync(stamp).mtimeMs;
  assert.equal(autoUpdateHooks(), false);
  assert.equal(fs.statSync(stamp).mtimeMs, before);
});

test("never downgrade or overwrite unreadable metadata, even on explicit install", (t) => {
  const { hooks, stamp } = fixture(t, newer);
  for (const text of [JSON.stringify({ hook: newer }), "{"]) {
    fs.writeFileSync(stamp, text);
    assert.equal(autoUpdateHooks(), false);
    assert.equal(installHookFiles(hooks), false);
    assert.equal(fs.readFileSync(stamp, "utf8"), text);
  }
  assert.equal(shouldReplaceHook("1.10.0", "1.9.9"), false);
  assert.equal(shouldReplaceHook("1.0.0", "1.0.0-rc.2"), false);
  assert.equal(shouldReplaceHook("1.0.0-rc.2", "1.0.0-rc.10"), true);
  assert.equal(shouldReplaceHook("1.0.0+aaaaaaaaaaaa", "1.0.0+bbbbbbbbbbbb"), false);
  assert.equal(shouldReplaceHook("1.0.0-rc.2+repo.1", "1.0.0-rc.2+published.9"), false);
  assert.equal(shouldReplaceHook("1.0.0-rc.2+repo", "1.0.0+published"), true);
  assert.equal(shouldReplaceHook("1.0.0-9007199254740992", "1.0.0-9007199254740993"), true);
});

test("upgrade recovers a stale lock and warns once for a pre-drain coordinator without signalling it", (t) => {
  const { hooks } = fixture(t);
  const lock = path.join(hooks, ".install.lock");
  fs.mkdirSync(lock);
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(lock, past, past);
  fs.writeFileSync(localFile(), JSON.stringify({ enabled: true, pid: process.pid }));
  const warn = t.mock.method(console, "warn", () => {});
  const kill = t.mock.method(process, "kill", () => assert.fail("legacy process must be left alone"));
  assert.equal(autoUpdateHooks(), true);
  assert.equal(autoUpdateHooks(), false);
  assert.equal(kill.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /restart it once when idle/i);
});

test("same stamp leaves the runtime and coordinator alone", async (t) => {
  const { stamp } = fixture(t, expectedHookVersion());
  const s = await serve({ cloud: null, port: 0, restart: () => assert.fail("already current") });
  try {
    const before = fs.statSync(stamp).mtimeMs;
    assert.equal(autoUpdateHooks(), false);
    s.checkForUpdate();
    assert.ok(s.server.listening);
    assert.equal(fs.statSync(stamp).mtimeMs, before);
  } finally { s.close(); }
});

test("only explicit connect reinstalls another build of the same release, without restarting", async (t) => {
  const current = expectedHookVersion();
  const other = current.slice(0, -1) + (current.endsWith("a") ? "b" : "a");
  const { home } = fixture(t, other);
  fs.writeFileSync(HOOK_FILE(), "checkout build");
  const s = await serve({ cloud: null, port: 0, restart: () => assert.fail("same release") });
  try {
    assert.equal(autoUpdateHooks(), false);
    assert.equal(readHookVersion(), other);
    assert.equal(fs.readFileSync(HOOK_FILE(), "utf8"), "checkout build");
    // Use the same registration path as memro connect in an isolated project.
    installHooks({ scope: "project", cwd: home, tool: "claude-code" });
    assert.equal(readHookVersion(), current);
    assert.equal(expectedHookVersion(fs.readFileSync(HOOK_FILE())), current);
    s.checkForUpdate();
    assert.ok(s.server.listening);
  } finally { s.close(); }
});

test("environment and local settings can opt out of updates and restarts", async (t) => {
  fixture(t);
  process.env.MEMRO_AUTO_UPDATE = "0";
  assert.equal(autoUpdateHooks(), false);
  delete process.env.MEMRO_AUTO_UPDATE;
  fs.writeFileSync(localFile(), '{"enabled":true,"auto_update_hooks":false}');
  assert.equal(autoUpdateHooks(), false);
  assert.equal(readHookVersion(), older);
  const s = await serve({ cloud: null, port: 0, restart: () => assert.fail("opted out") });
  try {
    installHookFiles(path.dirname(HOOK_FILE()));
    s.checkForUpdate();
    assert.ok(s.server.listening);
  } finally { s.close(); }
});

test("two concurrent updaters install once and an idle coordinator restarts once on the same port", async (t) => {
  const { hooks } = fixture(t);
  const ports = [];
  const s = await serve({ cloud: null, port: 0, restart: port => ports.push(port) });
  try {
    s.checkForUpdate();
    assert.ok(s.server.listening);
    const lock = path.join(hooks, ".install.lock");
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, String(process.pid)), "");
    assert.equal(autoUpdateHooks(), false);
    assert.equal(readHookVersion(), older);
    fs.rmSync(lock, { recursive: true });
    const update = () => run(["--input-type=module", "-e",
      "import { autoUpdateHooks } from './src/clients.js'; console.log(autoUpdateHooks())"]);
    assert.deepEqual((await Promise.all([update(), update()])).sort(), ["false", "true"]);
    assert.equal(readHookVersion(), expectedHookVersion());
    await until(() => ports.length);
    s.checkForUpdate();
    assert.deepEqual(ports, [s.port]);
    assert.equal(s.server.listening, false);
    assert.equal(fs.existsSync(lock), false);
  } finally { s.close(); }
});

test("an in-flight sync finishes before restart and events queued during it survive", async (t) => {
  const { saved } = fixture(t);
  let release, busy = false, restarts = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const fetchImpl = async url => {
    if (url.endsWith("/coordination/sync")) {
      busy = true;
      await gate;
      busy = false;
    }
    return { ok: true, status: 200, json: async () => ({ claims: [], presence: [] }) };
  };
  const s = await serve({ cloud: { api: "https://example.invalid" }, port: 0, fetchImpl,
    restart: () => { assert.equal(busy, false); restarts++; } });
  try {
    assert.ok(busy);
    assert.equal(autoUpdateHooks(), true);
    s.checkForUpdate();
    assert.ok(s.server.listening);
    assert.equal(restarts, 0);
    s.coordinator.routes["POST /coordination/events"]({ events: [{ session: "queued" }] });
    release();
    await until(() => restarts === 1);
    assert.deepEqual(saved().events, [{ session: "queued" }]);
  } finally { release(); s.close(); }
});

test("the coordinator retries instead of losing a lease if the snapshot cannot be saved", async (t) => {
  const { home, saved } = fixture(t);
  const state = path.join(home, ".memro", "local-state.json");
  let restarts = 0;
  const s = await serve({ cloud: null, port: 0, restart: () => restarts++ });
  try {
    s.coordinator.routes["POST /coordination/claim"]({ resource: "repo/a", session_id: "keep" });
    fs.mkdirSync(state);
    assert.equal(autoUpdateHooks(), true);
    s.checkForUpdate();
    assert.ok(s.server.listening);
    assert.equal(restarts, 0);
    fs.rmdirSync(state);
    s.checkForUpdate();
    await until(() => restarts === 1);
    assert.ok(saved().leases.some(l => l.session === "keep"));
  } finally { s.close(); }
});

test("a partially received claim drains before restart and its lease is saved", async (t) => {
  const { saved } = fixture(t);
  let restarts = 0;
  const s = await serve({ cloud: null, port: 0, restart: () => restarts++ });
  const received = once(s.server, "request");
  const req = http.request({ host: "127.0.0.1", port: s.port, method: "POST", agent: false,
    path: "/coordination/claim", headers: { Authorization: "Bearer " + s.token } });
  try {
    const response = once(req, "response");
    req.write('{"session_id":"caller",');
    await received;
    assert.equal(autoUpdateHooks(), true);
    s.checkForUpdate();
    assert.ok(s.server.listening);
    assert.equal(restarts, 0);
    req.end('"resource":"repo/file"}');
    const [res] = await response;
    res.resume();
    assert.equal(res.statusCode, 200);
    await until(() => restarts === 1);
    assert.ok(saved().leases.some(l => l.session === "caller" && l.resource === "repo/file"));
  } finally { req.destroy(); s.close(); }
});

test("installed coordinator starts a real hidden replacement with its port, identity and leases", async (t) => {
  let child;
  const { hooks } = fixture(t, older, () => stopCoordinator(child));
  const installed = await import(pathToFileURL(path.join(hooks, "memro-local.mjs")).href);
  const s = await installed.serve({ cloud: null, port: 0, restart: port => { child = installed.restartCoordinator(port); } });
  try {
    s.coordinator.routes["POST /coordination/claim"]({ resource: "repo/a", session_id: "keep" });
    assert.equal(autoUpdateHooks(), true);
    s.checkForUpdate();
    await until(() => child && readLocal().pid === child.pid);
    assert.equal(readLocal().coordinator_hook, expectedHookVersion());
    assert.equal(readLocal().machine_id, s.machine);
    const r = await fetch("http://127.0.0.1:" + s.port + "/coordination/active", {
      headers: { Authorization: "Bearer " + s.token }, signal: AbortSignal.timeout(2000) });
    assert.ok(r.ok);
    assert.ok((await r.json()).claims.some(c => c.session_id === "keep"));
  } finally {
    s.close();
  }
});

// #456: after connect switched to a team key, the coordinator kept syncing with the old one.
test("the coordinator restarts when connect saves a different key, and only then", async (t) => {
  const { home } = fixture(t, expectedHookVersion());
  const creds = path.join(home, ".memro", "credentials.json");
  let saved = { api: "https://api.test", apiKey: "personal-key" };
  let restarts = 0;
  const s = await serve({ cloud: { api: "https://api.test", apiKey: "personal-key" }, loadCloud: () => saved, port: 0,
    fetchImpl: async () => new Response("{}", { status: 200 }), startRunner: async () => true, restart: () => restarts++ });
  try {
    const touch = (seconds) => { fs.writeFileSync(creds, "{}"); fs.utimesSync(creds, new Date(), new Date(Date.now() + seconds * 1000)); };
    touch(5); // rewritten with the same key: nothing to do
    s.checkForUpdate();
    assert.ok(s.server.listening);
    assert.equal(restarts, 0);
    saved = { api: "https://api.test", apiKey: "team-key" };
    fs.writeFileSync(localFile(), JSON.stringify({ ...readLocal(), auto_update_hooks: false })); // opting out of hook updates doesn't keep the old key
    touch(10);
    s.checkForUpdate();
    await until(() => restarts === 1);
  } finally { s.close(); }
});

test("an offline coordinator restarts when the machine connects to an account", async (t) => {
  const { home } = fixture(t, expectedHookVersion());
  let restarts = 0;
  const s = await serve({ cloud: null, loadCloud: () => ({ api: "https://api.test", apiKey: "new-key" }), port: 0,
    restart: () => restarts++ });
  try {
    const creds = path.join(home, ".memro", "credentials.json");
    fs.writeFileSync(creds, "{}");
    fs.utimesSync(creds, new Date(), new Date(Date.now() + 5000));
    s.checkForUpdate();
    await until(() => restarts === 1);
  } finally { s.close(); }
});

// #457: test runs left coordinators running after their temporary MEMRO_HOME was deleted.
test("a coordinator stops once its MEMRO_HOME is deleted", async t => {
  const { home } = fixture(t, expectedHookVersion());
  let gone = 0;
  // A cloud coordinator has no open SQLite file and can lose its entire home.
  const s = await serve({ cloud: { api: "https://api.test", apiKey: "fixture" }, port: 0,
    fetchImpl: async () => Response.json({ presence: [], intents: [], claims: [] }),
    onHomeGone: () => gone++ });
  try {
    fs.rmSync(path.join(home, ".memro"), { recursive: true, force: true });
    await until(() => gone === 1);
    assert.equal(s.server.listening, false);
  } finally { s.close(); }
});

test("a coordinator releases SQLite when its registration is removed", async (t) => {
  const { home } = fixture(t, expectedHookVersion());
  let gone = 0;
  const s = await serve({ cloud: null, port: 0, onHomeGone: () => gone++ });
  try {
    await sleep(1100);
    assert.equal(gone, 0, "still running while its home exists");
    fs.rmSync(localFile());
    await until(() => gone === 1);
    fs.rmSync(path.join(home, ".memro"), { recursive: true, force: true });
    assert.equal(s.server.listening, false);
  } finally { s.close(); }
});
