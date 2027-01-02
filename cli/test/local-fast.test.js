// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { spawn, execFile, execFileSync } from "../src/child.js";
import { acquireWriter, lightDatabase, openLightStore, sqliteAvailable } from "../src/light-store.js";
import { ensureBackup, preferInstalledBlood, requireFast } from "../src/local-fast.js";
import { fastBinary, localFile, memoryFile, readLocal } from "../src/local.js";
import { stopCoordinator } from "../test-support/coordinator.js";

function profile(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-switch-"));
  process.env.HOME = process.env.USERPROFILE = process.env.MEMRO_HOME = home;
  process.env.MEMRO_KEYCHAIN = "off";
  for (const key of ["MEMRO_API_URL","MEMRO_API_KEY","MEMRO_LOCAL_PORT"]) delete process.env[key];
  // Windows keeps the coordinator's working directory and database handles
  // open until process exit. Always stop children before deleting the profile.
  const stops = [];
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 8 });
  });
  const dir = path.dirname(localFile());
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, "credentials.json"), '{"mode":"local"}');
  return { dir, stops };
}

test("unsupported platforms and absent builds leave Node selected", t => {
  profile(t);
  assert.throws(() => requireFast("darwin", "x64"), /No tested/);
  assert.throws(() => requireFast("darwin", "arm64"), /missing or incompatible|node:sqlite/);
  assert.equal(readLocal().engine, undefined);
});

test("verified backup includes WAL commits, survives repeated activation and refuses damage", { skip: !sqliteAvailable() }, async t => {
  const { dir } = profile(t);
  const store = openLightStore(memoryFile());
  store.db.exec("PRAGMA journal_mode=WAL");
  store.insert({ id: "1", content: "first" });
  const file = lightDatabase(memoryFile());
  const backup = await ensureBackup(file);
  const bytes = fs.readFileSync(backup);
  store.insert({ id: "2", content: "second" });
  await ensureBackup(file);
  assert.deepEqual(fs.readFileSync(backup), bytes);
  const release = acquireWriter(dir);
  try { assert.throws(() => acquireWriter(dir), /writer lock/); } finally { release(); }
  fs.writeFileSync(backup, "corrupt");
  await assert.rejects(ensureBackup(file));
  assert.equal(store.records().length, 2);
  store.close();
});

test("local on --fast and local off use one SQLite store and preserve vectors", { skip: !process.env.MEMRO_BLOOD_TEST_BINARY }, async t => {
  const { dir, stops } = profile(t);
  fs.mkdirSync(path.dirname(fastBinary()));
  fs.copyFileSync(process.env.MEMRO_BLOOD_TEST_BINARY, fastBinary());
  const db = lightDatabase(memoryFile());
  const store = openLightStore(memoryFile());
  store.insert({ id: "1", content: "launch one" });
  store.db.exec("INSERT INTO vectors VALUES(1,'m','v',1,'ready',X'0000803F')");
  store.close();
  // Exercise this CI build through a private CLI copy. Production never
  // accepts a path, release URL or digest override from the environment.
  const copy = path.join(dir, "cli");
  fs.mkdirSync(copy);
  for (const part of ["bin", "src", "package.json"]) {
    fs.cpSync(fileURLToPath(new URL("../" + part, import.meta.url)), path.join(copy,part), { recursive: true });
  }
  const pins = path.join(copy, "src", "blood-release.json");
  const manifest = JSON.parse(fs.readFileSync(pins, "utf8"));
  const name = "memro-blood-" + process.platform + "-" + process.arch + (process.platform === "win32" ? ".exe" : "");
  manifest.sha256[name] = createHash("sha256").update(fs.readFileSync(fastBinary())).digest("hex");
  fs.writeFileSync(pins, JSON.stringify(manifest));
  const cli = path.join(copy, "bin", "memro.js");
  const invoke = (...args) => new Promise(resolve => execFile(process.execPath, [cli, "local", ...args], {
    cwd: dir, encoding: "utf8", timeout: 20000, env: { HOME: process.env.HOME, USERPROFILE: process.env.HOME,
      MEMRO_HOME: process.env.HOME, MEMRO_KEYCHAIN: "off", PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      MEMRO_OFFLINE: "1", MEMRO_LOCAL_PORT: "0" },
  }, (err, stdout, stderr) => resolve({ status: err?.code || 0, stdout, stderr })));
  const node = spawn(process.execPath, ["--input-type=module", "-e",
    `import {serve} from ${JSON.stringify(new URL("../src/local.js",import.meta.url).href)};
     const s=await serve({port:0,cloud:null});process.on("SIGTERM",()=>{s.close();process.exit(0)});`],
    { cwd: dir, stdio: "ignore" });
  stops.push(() => stopCoordinator(node));
  for (let i = 0; i < 500 && readLocal().pid !== node.pid; i++) await wait(10);
  assert.equal(readLocal().pid, node.pid);
  const on = await invoke("on", "--fast");
  assert.equal(on.status, 0, on.stderr);
  stops.push(async () => { if (readLocal().engine === "blood") await invoke("off"); });
  assert.match(on.stdout, /Keyword search only/);
  const { port, token, engine } = readLocal();
  assert.equal(engine, "blood");
  assert.notEqual(port, 47817);
  assert.throws(() => acquireWriter(dir), /writer lock/);
  const response = await fetch("http://127.0.0.1:" + port + "/memory", { method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ content: "launch two" }) });
  assert.equal(response.status, 200);
  const { id } = await response.json();
  const sql = "PRAGMA integrity_check; SELECT seq,hex(record),exported FROM notes ORDER BY seq; SELECT hex(embedding) FROM vectors";
  const official = execFileSync("sqlite3", ["-readonly", db, sql], { encoding: "utf8" }).trim().split(/\r?\n/);
  const { DatabaseSync } = await import("node:sqlite");
  const check = new DatabaseSync(db, { readOnly: true });
  assert.equal(check.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.deepEqual(official, ["ok", ...check.prepare("SELECT seq,hex(record),exported FROM notes ORDER BY seq").all().map(row => Object.values(row).join("|")), "0000803F"]);
  check.close();
  const forceNode = await invoke("on", "--node");
  assert.equal(forceNode.status, 0, forceNode.stderr);
  assert.equal(readLocal().engine, undefined);
  fs.writeFileSync(path.join(dir, "light-search.json"), '{"provider":"local"}');
  const semantic = await invoke("on");
  assert.equal(semantic.status, 0, semantic.stderr);
  assert.equal(readLocal().engine, undefined);
  fs.unlinkSync(path.join(dir, "light-search.json"));
  const auto = await invoke("on");
  assert.equal(auto.status, 0, auto.stderr);
  assert.match(auto.stdout, /Using installed Blood/);
  assert.equal(readLocal().engine, "blood");
  const off = await invoke("off");
  assert.equal(off.status, 0, off.stderr);
  assert.equal(readLocal().engine, undefined);
  assert.equal(readLocal().enabled, false);
  assert.ok(fs.existsSync(path.join(dir,"local-memory.before-blood.sqlite")));
  const reopened = openLightStore(memoryFile());
  assert.deepEqual(reopened.records().map(row => row.id), ["1", id]);
  assert.equal(reopened.db.prepare("SELECT hex(embedding) AS bytes FROM vectors").get().bytes, "0000803F");
  reopened.close();
});

test("an installed hook falls back to Node if the fast executable disappears", { skip: !sqliteAvailable() }, async t => {
  const { dir, stops } = profile(t);
  const net = await import("node:net");
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  assert.notEqual(port, 47817);
  fs.writeFileSync(path.join(dir, "credentials.json"), '{"mode":"local"}');
  fs.writeFileSync(localFile(), JSON.stringify({ engine: "blood", enabled: true, port }));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/local.js", import.meta.url))],
    { cwd: dir, stdio: "ignore", env: { HOME: process.env.HOME, USERPROFILE: process.env.HOME, MEMRO_HOME: process.env.HOME,
      MEMRO_KEYCHAIN: "off", MEMRO_LOCAL_PORT: String(port), PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
  stops.push(() => stopCoordinator(child));
  for (let i = 0; i < 500 && readLocal().pid !== child.pid; i++) await wait(10);
  assert.equal(readLocal().pid, child.pid);
  assert.equal(readLocal().engine, undefined);
  assert.throws(() => acquireWriter(dir), /writer lock/);
});

// The four-platform Blood job sets this only after building the coordinator.
// Exercise real MCP and edit hooks against the same cases as the Node suite.
if (process.env.MEMRO_BLOOD_TEST_BINARY) {
  await import("./memory-context.test.js");
  await import("./download-check.test.js");
}

test("automatic Blood selection skips missing builds, standalone stores and semantic search", t => {
  const { dir } = profile(t);
  const warnings = [];
  const choose = (settings = {}) => preferInstalledBlood(settings, text => warnings.push(text));
  assert.equal(choose(), false);
  fs.mkdirSync(path.dirname(fastBinary()));
  fs.writeFileSync(fastBinary(), "invalid binary");
  assert.equal(choose({standalone:true}), false);
  const config = path.join(dir, "light-search.json");
  fs.writeFileSync(config, '{"provider":"local"}');
  assert.equal(choose(), false);
  fs.writeFileSync(config, 'invalid');
  assert.equal(choose(), false);
  assert.deepEqual(warnings, []);
  fs.unlinkSync(config);
  assert.equal(choose(), false);
  assert.match(warnings[0], /Using Node/);
});
