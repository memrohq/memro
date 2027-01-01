// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { spawn } from "../../src/child.js";
import { sqliteAvailable } from "../../src/light-store.js";
import { waitForCoordinator } from "../../test-support/coordinator.js";

const sessions = Array.from({ length: 10 }, (_, i) => "codex:soak000" + i);
const source = new URL("../../src/local.js", import.meta.url).href;

// Bind only loopback on a new port. Closing the supervisor's pipe also
// retires the child if the supervisor is interrupted during a long run.
export async function startCoordinator(home, reportRequest = () => {}) {
  const program = "import { serve } from " + JSON.stringify(source) + ";" +
    "process.stdin.resume(); process.stdin.once('end',()=>process.exit(0));" +
    "await serve({port:0,cloud:null,loadCloud:()=>null});";
  const child = spawn(process.execPath, ["--input-type=module", "-e", program], {
    cwd: home, stdio: ["pipe", "ignore", "ignore"],
    env: { HOME: home, USERPROFILE: home, MEMRO_HOME: home, TMPDIR: home, TMP: home, TEMP: home,
      PATH: home, SystemRoot: process.env.SystemRoot, MEMRO_KEYCHAIN: "off", MEMRO_LOCAL_PORT: "0",
      MEMRO_DISABLE_AUTO_UPDATE: "1", MEMRO_DISABLE_CONFLICT_SCAN: "1" },
  });
  const closed = new Promise(resolve => child.once("close", resolve));
  const failed = new Promise((_, reject) => child.once("error", reject));
  async function crash() {
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await closed;
  }
  try {
    const file = path.join(home, ".memro", "local.json");
    const { port, token } = await Promise.race([waitForCoordinator(child, file), failed]);
    const url = "http://127.0.0.1:" + port;
    const nonce = randomUUID();
    const request = (route, options) => fetch(url + route, {
      signal: AbortSignal.timeout(10000), redirect: "error", ...options,
    });
    const health = await (await request("/health?nonce=" + nonce)).json();
    assert.ok(health.offline_only && child.pid === health.pid &&
      createHmac("sha256", token).update(nonce).digest("hex") === health.proof, "Unexpected coordinator");
    return { crash, async call(route, body, expected = 200) {
      const started = performance.now();
      let status;
      const operation = route.split("?")[0];
      try {
        const res = await request(route, { method: body ? "POST" : "GET",
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify(body) });
        status = res.status;
        assert.equal(status, expected, "Unexpected status for " + operation);
        if (expected === 200) return await res.json();
        await res.body?.cancel();
      } catch (error) {
        reportRequest({ operation, status, error: error.name, childExit: child.exitCode,
          elapsedMs: Math.round(performance.now() - started) });
        throw error;
      } finally {
        reportRequest({ operation, elapsedMs: Math.ceil(performance.now() - started) });
      }
    } };
  } catch (err) {
    await crash();
    throw err;
  }
}

function available(dir) {
  const { bavail, bsize } = fs.statfsSync(dir);
  if (bavail * bsize < 2.5 * 1024 ** 3) throw Error("Free disk space below 2.5 GiB");
}

// Count each receipt exactly once, independently of the coordinator's
// in-memory search cache. Read the database after a forced process exit.
async function audit(home, receipts) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(home, ".memro", "local-memory.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    const pending = new Map(receipts);
    for (const row of db.prepare("SELECT record FROM notes WHERE exported=0").iterate()) {
      const note = JSON.parse(row.record);
      const expected = pending.get(note.save_id);
      assert.ok(expected && expected.id === note.id && expected.content === note.content &&
        expected.project_id === note.project_id, "Unexpected, duplicated or changed memory");
      pending.delete(note.save_id);
    }
    assert.equal(pending.size, 0, "Acknowledged writes missing");
    return receipts.size;
  } finally { db.close(); }
}

// The first round starts immediately, even for a partial final interval.
// Compare integer counts so the 99% requirement never rounds down.
export function meetsRoundCoverage(rounds, seconds, interval) {
  const scheduled = Math.ceil(seconds * 1000 / interval);
  return rounds > 0 && scheduled > 0 && rounds * 100 >= scheduled * 99;
}

// A timer can fire just before its target. Recheck the monotonic clock
// before allowing another round, including at the end of the run.
export async function waitUntil(target, sleep = wait, clock = () => performance.now()) {
  for (;;) {
    const remaining = target - clock();
    if (remaining <= 0) return;
    await sleep(Math.ceil(remaining));
  }
}

export async function runSoak({ out, seconds = 86400, interval = 10000, restartEvery = 360 }) {
  if (!sqliteAvailable()) throw Error("Endurance requires node:sqlite.");
  for (const [key, n, min, max] of [["seconds", seconds, 1, 86400], ["interval", interval, 100, 30000],
    ["restartEvery", restartEvery, 1, 86400]]) {
    if (!Number.isInteger(n) || n < min || n > max) throw Error("Invalid " + key);
  }
  if (Math.ceil(seconds * 1000 / interval) > 20000) throw Error("Limit each run to 20,000 rounds.");
  if (!out) throw Error("Choose a new directory with --out.");
  fs.mkdirSync(out, { mode: 0o700 });
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memro-soak-")));
  const receipts = new Map();
  const state = { state: "starting", pid: process.pid, seconds, intervalMs: interval, restartEvery,
    sessions: sessions.length, rounds: 0, granted: 0, denied: 0, handoffs: 0, acknowledged: 0,
    replayed: 0, restarts: 0, inspected: 0, gaps: 0, maxGapMs: 0, maxRaceMs: 0 };
  const report = () => {
    state.updated = new Date().toISOString();
    const tmp = path.join(out, "progress.tmp");
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, path.join(out, "progress.json"));
  };
  const delay = monitorEventLoopDelay({ resolution: 100 });
  delay.enable();
  state.maxRequestMs = {};
  const observe = sample => {
    const key = sample.operation;
    state.maxRequestMs[key] = Math.max(state.maxRequestMs[key] || 0, sample.elapsedMs);
    if (sample.error) state.firstFailure ??= sample;
  };
  let live;
  try {
    report();
    available(home);
    live = await startCoordinator(home, observe);
    const wall = Date.now();
    const started = performance.now(), deadline = started + seconds * 1000;
    state.started = new Date(wall).toISOString();
    state.due = new Date(wall + seconds * 1000).toISOString();
    state.state = "running";
    let prior = wall;
    for (;;) {
      const now = performance.now();
      const stamp = Date.now();
      const gap = stamp - prior;
      if (gap > Math.max(5000, interval * 2)) state.gaps++;
      state.maxGapMs = Math.max(state.maxGapMs, gap);
      prior = stamp;
      if (fs.existsSync(path.join(out, "STOP"))) { state.state = "stopped"; break; }
      if (now >= deadline) break;
      if (state.rounds % 30 === 0) { available(home); available(out); }
      const round = state.rounds + 1;
      state.attempt = round;
      const resource = "store/cart.js";
      const claim = session_id => ({ resource, session_id, ttl_seconds: 120, hook_probe: true });
      // Rotate submission order so no single session always arrives first.
      const t = performance.now();
      const contenders = await Promise.all(sessions.map(async (_, i) => {
        const session = sessions[(i + round) % sessions.length];
        return { session, result: await live.call("/coordination/claim", claim(session)) };
      }));
      state.maxRaceMs = Math.max(state.maxRaceMs, Math.ceil(performance.now() - t));
      const winners = contenders.filter(c => c.result.granted === true);
      assert.equal(winners.length, 1, "Expected exactly one owner");
      const [winner] = winners;
      const lease_id = winner.result.lease_id;
      const losers = contenders.filter(c => c !== winner);
      assert.ok(lease_id && losers.every(c => c.result.granted === false &&
        c.result.holder_session === winner.session), "Contenders disagreed on ownership");
      state.granted++;
      state.denied += losers.length;
      const peer = losers[0].session;
      const term = "receipt" + round;
      const note = { save_id: randomUUID(), content: "Keep " + term + " for the cart.", project_id: "store" };
      const saved = await live.call("/memory", note);
      assert.ok(saved.id && !saved.replayed);
      receipts.set(note.save_id, { ...note, id: saved.id });
      state.acknowledged++;
      if (round % restartEvery === 0) {
        await live.crash();
        state.inspected = await audit(home, receipts);
        live = await startCoordinator(home, observe);
        state.restarts++;
        const held = await live.call("/coordination/claim", claim(peer));
        assert.ok(held.granted === false && held.holder_session === winner.session, "Lost lease after kill");
      }
      const replay = await live.call("/memory", note);
      assert.ok(replay.replayed && replay.id === saved.id && replay.stored === receipts.size, "Replay mismatch");
      state.replayed++;
      const rows = await live.call("/search?project_id=store&limit=1&query=" + term);
      assert.equal(rows.results[0]?.id, saved.id, "Fresh recall missed a confirmed receipt");
      const other = await live.call("/search?project_id=other&query=" + term);
      assert.equal(other.results.length, 0, "Memory crossed project boundary");
      const summary = "Continue " + term;
      const owner = { ...claim(winner.session), lease_id };
      assert.ok((await live.call("/coordination/handoff", { ...owner, summary })).handed_off);
      const next = await live.call("/coordination/claim", claim(peer));
      assert.ok(next.granted && next.handoff_id && next.lease_id && next.lease_id !== lease_id &&
        next.handoff_from === winner.session && next.handoff_summary === summary, "Handoff mismatch");
      await live.call("/coordination/release", owner, 404);
      const active = await live.call("/coordination/active");
      assert.ok(active.claims.some(c => c.lease_id === next.lease_id && c.session_id === peer), "Stale release won");
      const done = await live.call("/coordination/release", { ...claim(peer), lease_id: next.lease_id,
        handoff_ack: next.handoff_id, status: "completed" });
      assert.ok(done.released);
      state.handoffs++;
      state.rounds++;
      state.maxSupervisorDelayMs = Math.round(delay.max / 1e6);
      report();
      await waitUntil(Math.min(now + interval, deadline));
    }
    await live.crash();
    state.inspected = await audit(home, receipts);
    state.elapsedMs = Math.floor(performance.now() - started);
    if (state.state !== "stopped") {
      assert.ok(state.gaps === 0 && meetsRoundCoverage(state.rounds, seconds, interval),
        "Interrupted run or insufficient round coverage");
      state.state = "passed";
    }
    report();
    return state;
  } catch (error) {
    state.state = "failed";
    state.error = String(error.name || error.code).slice(0, 80);
    state.maxSupervisorDelayMs = Math.round(delay.max / 1e6);
    if (live) {
      await live.crash();
      try { state.inspected = await audit(home, receipts); }
      catch (auditError) { state.auditError = auditError.name; }
    }
    report();
    throw error;
  } finally {
    delay.disable();
    await live?.crash();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { out: { type: "string" }, seconds: { type: "string" },
    interval: { type: "string" }, "restart-every": { type: "string" } } });
  const value = key => values[key] === undefined ? undefined : Number(values[key]);
  const result = await runSoak({ out: values.out, seconds: value("seconds"), interval: value("interval"),
    restartEvery: value("restart-every") });
  console.log(JSON.stringify(result));
  if (result.state !== "passed") process.exitCode = 1;
}
