// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startBlood } from "../../cli/test-support/blood.js";

const busy = { code: "queue_full", accepted: false, error: "Local storage is busy. The request did not run." };
const unknown = { code: "outcome_unknown", error: "Local storage is still busy. Check the outcome before retrying." };

function waitForMarker(dir, marker) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(Error("storage barrier not reached")), 5000);
    const watcher = fs.watch(dir, check);
    function done(err) {
      clearTimeout(timer);
      watcher.close();
      if (err) reject(err);
      else resolve();
    }
    function check() { if (fs.existsSync(marker)) done(); }
    check();
  });
}

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-storage-"));
  const dir = path.join(home, ".memro");
  const stops = [];
  t.after(async () => {
    await Promise.all(stops.map(stop => stop()));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });
  fs.mkdirSync(dir);
  const { port, token, child } = await startBlood(home, true, stops);
  assert.ok(port > 0 && port !== 47817);
  fs.unlinkSync(path.join(dir, "local-state.json.fail"));
  const call = async (route, body, auth = token) => {
    const start = performance.now();
    const response = await fetch("http://127.0.0.1:" + port + route, {
      method: body ? "POST" : "GET", body: JSON.stringify(body),
      headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    const data = await response.json();
    return { status: response.status, retry: response.headers.get("retry-after"), data, ms: performance.now() - start };
  };
  const marker = path.join(dir, "disk-hit");
  fs.writeFileSync(path.join(dir, "disk-fault"), "hold");
  return { call, child, dir, hit: () => waitForMarker(dir, marker), resume: () => fs.unlinkSync(marker) };
}

// Hold the real writer inside a filesystem operation until all deadlines have
// fired. The fixture removes the barrier only after proving no grant escaped.
for (const memory of [false, true]) {
  test(memory ? "SQLite stall and byte cap" : "claim stall and 32-waiter cap", async t => {
    const { call, hit, resume } = await fixture(t);
    const key = memory ? "save_id" : "claim_id";
    const request = memory ? { save_id: randomUUID(), content: "private orchard" }
      : { claim_id: randomUUID(), session_id: "holder", resource: "demo/item.js" };
    const active = call(memory ? "/memory" : "/coordination/claim", request);
    await hit();
    const capacity = memory ? 4 : 32;
    const queued = Array.from({ length: capacity + 1 }, (_, i) => call("/coordination/claim", {
      resource: "demo/never-" + i, session_id: "other", padding: memory ? "a".repeat(900 * 1024) : "",
    }));
    const all = Promise.all([active, ...queued]);
    const health = await call("/health?nonce=test");
    assert.equal(health.status, 200);
    assert.ok(health.data.proof);
    assert.equal((await call("/coordination/active", undefined, "wrong")).status, 401);
    const [running, ...waiting] = await all;
    assert.equal(running.status, 503);
    assert.equal(running.retry, null);
    assert.deepEqual(running.data, { ...unknown, [key]: request[key] });
    assert.ok(running.ms >= 7900 && running.ms < 10000, "expected 8-second deadline, got " + running.ms);
    for (const r of waiting) {
      assert.equal(r.status, 503);
      assert.equal(r.retry, "1");
      assert.deepEqual(r.data, busy);
    }
    assert.equal(waiting.filter(r => r.ms < 4000).length, 1, "one immediate rejection");
    assert.equal(waiting.filter(r => r.ms >= 7900).length, capacity, "all admitted waiters expired");
    resume();
    const after = await call("/coordination/active");
    assert.equal(after.status, 200);
    assert.deepEqual(after.data.claims.map(c => c.resource), memory ? [] : [request.resource]);
    if (memory) {
      const retry = await call("/memory", request);
      assert.equal(retry.status, 200);
      assert.equal(retry.data.replayed, true);
      assert.equal(retry.data.stored, 1);
    } else {
      const peer = await call("/coordination/claim", { resource: request.resource, session_id: "other" });
      assert.equal(peer.data.granted, false);
    }
  });
}

test("SIGTERM drains a started claim before releasing the writer", {
  skip: process.platform === "win32", timeout: 15000,
}, async t => {
  const { call, child, dir, hit, resume } = await fixture(t);
  const resource = "demo/shutdown.js";
  const pending = call("/coordination/claim", { resource, session_id: "owner" });
  await hit();
  const exited = once(child, "exit");
  assert.ok(child.kill("SIGTERM"));
  resume();
  const [answer, status] = await Promise.all([pending, exited]);
  assert.deepEqual(status, [0, null]);
  assert.equal(answer.data.granted, true);
  const state = JSON.parse(fs.readFileSync(path.join(dir, "local-state.json"), "utf8"));
  assert.deepEqual(state.leases.map(row => row.resource), [resource]);
});
