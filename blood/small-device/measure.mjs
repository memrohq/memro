// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { spawn } from "../../cli/src/child.js";
import { openLightStore } from "../../cli/src/light-store.js";

const total = 10000;

export function distribution(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const percentile = p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(3);
  return { samples: sorted.length, p50_ms: percentile(0.5), p95_ms: percentile(0.95) };
}

export function validatePort(port) {
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535 && port !== 47817);
  return port;
}

function seed(dir) {
  const store = openLightStore(path.join(dir, "local-memory.json"));
  try {
    store.db.exec("BEGIN");
    for (let i = 0; i < total; i++) {
      store.insert({ id: "note-" + i, project_id: "device", memory_type: "semantic",
        content: "Build ticket" + i + " uses the local test runner before deployment.",
        created_at: "2026-01-01T00:00:00Z" });
    }
    store.db.exec("COMMIT");
  } finally { store.close(); }
  fs.copyFileSync(path.join(dir, "local-memory.sqlite"), path.join(dir, "local-memory.before-blood.sqlite"));
  fs.writeFileSync(path.join(dir, "credentials.json"), '{"mode":"local"}');
  fs.writeFileSync(path.join(dir, "local.json"), '{"engine":"blood","enabled":true}');
}

function memory(pid) {
  const status = fs.readFileSync("/proc/" + pid + "/status", "utf8");
  const kib = key => Number(status.match(new RegExp("^" + key + ":\\s+(\\d+) kB", "m"))[1]);
  return { rss: kib("VmRSS"), peak: kib("VmHWM") };
}

async function exercise(binary, home, dir) {
  const started = performance.now();
  const child = spawn(binary, ["--offline"], {
    cwd: home, env: { HOME: home, MEMRO_HOME: home, MEMRO_LOCAL_PORT: "0" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  let stopped = false;
  const closed = new Promise(resolve => child.once("close", () => { stopped = true; resolve(); }));
  let problem;
  child.once("error", err => { problem = err; });
  try {
    let config;
    for (;;) {
      if (problem) throw problem;
      assert.ok(!stopped && performance.now() - started < 30000, "coordinator failed to start");
      config = JSON.parse(fs.readFileSync(path.join(dir, "local.json"), "utf8"));
      if (config.pid === child.pid && config.token) break;
      await delay(2);
    }
    const base = "http://127.0.0.1:" + validatePort(config.port);
    async function request(route, body) {
      const response = await fetch(base + route, {
        method: body ? "POST" : "GET", body: body && JSON.stringify(body),
        headers: { Authorization: "Bearer " + config.token, "Content-Type": "application/json" },
        redirect: "error", signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200, route);
      return response.json();
    }
    const health = await request("/health");
    assert.equal(health.pid, child.pid);
    assert.equal(health.engine, "blood");
    const startup = performance.now() - started;
    await delay(1000);
    const idle = memory(child.pid).rss;
    const claim = [], recall = [];
    for (let i = 0; i < 105; i++) {
      const index = (i * 7919) % total;
      const row = { session_id: "fixture", resource: "device/file" + i };
      const before = performance.now();
      const grant = await request("/coordination/claim", row);
      const duration = performance.now() - before;
      assert.ok(grant.granted && grant.lease_id);
      const release = await request("/coordination/release", { ...row, lease_id: grant.lease_id });
      assert.ok(release.released);
      const query = "/search?project_id=device&limit=1&query=ticket" + index;
      const start = performance.now();
      const result = await request(query);
      const elapsed = performance.now() - start;
      assert.equal(result.results[0]?.id, "note-" + index);
      if (i >= 5) { claim.push(duration); recall.push(elapsed); }
    }
    return { notes: total, node: process.version, binary_bytes: fs.statSync(binary).size,
      startup_ms: +startup.toFixed(3), idle_kib: idle, peak_kib: memory(child.pid).peak,
      claim: distribution(claim), recall: distribution(recall) };
  } finally {
    if (!stopped) child.kill("SIGKILL");
    await closed;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.platform, "linux");
  assert.equal(process.arch, "arm64");
  const binary = fs.realpathSync(process.argv[2]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-small-"));
  try {
    const dir = path.join(home, ".memro");
    seed(dir);
    console.log(JSON.stringify(await exercise(binary, home, dir)));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}
