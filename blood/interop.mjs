// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Run with Node 24, a built coordinator and the official sqlite3 command.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { openLightStore } from "../cli/src/light-store.js";

const binary = path.resolve(process.argv[2]);
const sql = [
  "SELECT seq,hex(record),exported FROM notes ORDER BY seq",
  "SELECT seq,hex(model),hex(version),dims,hex(status),typeof(embedding),hex(embedding) FROM vectors ORDER BY model,version,seq",
  "SELECT hex(digest) FROM imports ORDER BY digest",
];
function verify(file) {
  // Let native SQLite close its WAL index on the last connection. A read-only
  // last connection can leave a live -shm which Windows bsqlite refuses.
  const db = new DatabaseSync(file);
  try {
    const results = ["PRAGMA integrity_check", ...sql].map(q => {
      const rows = db.prepare(q).all().map(row => Object.values(row).join("|"));
      const cli = execFileSync("sqlite3", ["-readonly", "-batch", file, q], { encoding: "utf8" }).trim().split(/\r?\n/).filter(Boolean);
      assert.deepEqual(cli, rows);
      return rows;
    });
    assert.deepEqual(results[0], ["ok"]);
    return results.slice(1);
  } finally { db.close(); }
}
for (const mode of ["DELETE", "WAL"]) test("Node → Blood → SQLite and Node, " + mode, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-blood-"));
  const dir = path.join(home, ".memro");
  const file = path.join(dir, "local-memory.sqlite");
  const backup = path.join(dir, "local-memory.before-blood.sqlite");
  const lock = path.join(dir, "local-writer.sqlite");
  const config = path.join(dir, "local.json");
  let p = 0;
  const env = { HOME: home, USERPROFILE: home, MEMRO_HOME: home, MEMRO_LOCAL_PORT: "0",
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMP: home, TEMP: home };
  let child, token;
  const stop = async () => {
    if (child?.exitCode === null && !child.signalCode) {
      const closed = once(child, "exit");
      child.kill("SIGKILL");
      await closed;
    }
  };
  t.after(async () => {
    await stop();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });
  let executable = binary;
  const launch = () => spawn(executable, ["--offline"], { cwd: home, env, stdio: "inherit" });
  const call = async (route, body, status = 200) => {
    const res = await fetch("http://127.0.0.1:" + p + route, {
      method: body ? "POST" : "GET", signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result));
    return result;
  };
  const start = async () => {
    child = launch();
    for (let i = 0; i < 500; i++) {
      assert.equal(child.exitCode, null, "Blood exited " + child.exitCode);
      const cfg = JSON.parse(fs.readFileSync(config, "utf8"));
      if (cfg.pid === child.pid) {
        p = cfg.port;
        assert.ok(p > 0 && p !== 47817);
        token = cfg.token;
        const health = await call("/health?nonce=abc");
        assert.equal(health.proof, createHmac("sha256", token).update("abc").digest("hex"));
        assert.equal(health.engine, "blood");
        assert.equal(health.search_mode, "keyword");
        return;
      }
      await wait(20);
    }
    assert.fail("startup timeout");
  };
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(config, JSON.stringify({ engine: "blood", enabled: true, port: p }));
  fs.writeFileSync(path.join(dir,"credentials.json"), '{"mode":"local"}');
  const store = openLightStore(path.join(dir,"local-memory.json"));
  store.db.exec("PRAGMA journal_mode=" + mode);
  const seq = store.insert({ id: "a", content: "launch 水", project_id: "demo", created_at: "2026-12-01T00:00:00.000Z" });
  store.insert({ id: "b", content: "archived launch" });
  store.db.exec("UPDATE notes SET exported=1 WHERE seq=2; INSERT INTO imports VALUES ('digest')");
  store.db.prepare("INSERT INTO vectors VALUES (?,?,?,?,?,?)").run(seq,"model","v1",3,"ready",Buffer.from("0000803f0080ff0000000000","hex"));
  store.close();
  const before = verify(file);
  const guard = new DatabaseSync(lock);
  guard.exec("CREATE TABLE guard (id INTEGER PRIMARY KEY)");
  assert.equal((await once(launch(), "exit"))[0], 5, "missing backup");
  const original = new DatabaseSync(file);
  original.prepare("VACUUM INTO ?").run(backup);
  original.close();
  assert.deepEqual(verify(backup), before);
  guard.exec("BEGIN EXCLUSIVE");
  assert.equal((await once(launch(), "exit"))[0], 3, "Node owns the writer lock");
  guard.exec("ROLLBACK");
  await start();
  assert.throws(() => guard.exec("BEGIN EXCLUSIVE"), /locked|busy/i);
  guard.close();
  // #668. A stale explicit ID cannot consume a replacement or overwrite
  // the next note. An absent ID still permits an intent-only handoff.
  const a = { resource: "demo/total.js", session_id: "A" };
  const b = { ...a, session_id: "B" };
  const claim = who => call("/coordination/claim", who);
  const stale = { ...a, lease_id: (await claim(a)).lease_id, summary: "obsolete" };
  await call("/coordination/release", stale);
  await call("/coordination/handoff", stale, 404);
  const current = (await claim(a)).lease_id;
  assert.notEqual(current, stale.lease_id);
  await call("/coordination/handoff", stale, 404);
  assert.equal((await claim(b)).granted, false);
  assert.equal((await claim(a)).lease_id, current);
  await call("/coordination/handoff", { ...a, lease_id: current, summary: "current" });
  await call("/coordination/handoff", stale, 404);
  assert.equal((await claim(b)).handoff_summary, "current");
  const expiring = { ...a, resource: "demo/brief.txt", ttl_seconds: 1 };
  const expired = (await claim(expiring)).lease_id;
  await wait(1100);
  await call("/coordination/handoff", { ...expiring, lease_id: expired, summary: "old" }, 404);
  await call("/coordination/handoff", { ...expiring, summary: "intent only" });
  assert.equal((await claim({ ...expiring, session_id: "B" })).handoff_summary, "intent only");
  assert.deepEqual((await call("/search?query=launch")).results.map(x => x.id), ["a"]);
  const { id } = await call("/memory", { content: "it's a café 水", project_id: "demo" });
  const after = verify(file);
  assert.deepEqual(after[0].slice(0, 2), before[0]);
  assert.equal(after[0].length, 3);
  assert.deepEqual(after.slice(1), before.slice(1));
  assert.deepEqual(verify(backup), before);
  await stop();
  await start();
  assert.equal((await call("/search?query=caf%C3%A9")).results[0].id, id);
  await stop();
  const reopened = openLightStore(path.join(dir,"local-memory.json"));
  assert.deepEqual(reopened.records().map(n => n.id), ["a", id]);
  reopened.close();
  assert.deepEqual(verify(file), after);

  // This second build has a test-only pause after INSERT and before COMMIT.
  executable = path.resolve(process.argv[3]);
  fs.writeFileSync(path.join(dir, "pause"), "");
  await start();
  const pending = call("/memory", { content: "uncommitted" }).then(() => false, () => true);
  for (let i = 0; i < 500 && !fs.existsSync(path.join(dir, "in-transaction")); i++) await wait(10);
  assert.ok(fs.existsSync(path.join(dir, "in-transaction")));
  await stop();
  assert.equal(await pending, true);
  assert.deepEqual(verify(file), after);
  executable = binary;
  await start();
  assert.deepEqual((await call("/search?query=uncommitted")).results, []);
  await stop();
});
