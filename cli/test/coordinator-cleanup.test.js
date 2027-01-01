// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "../src/child.js";
import { sqliteAvailable } from "../src/light-store.js";
import { coordinatorHome, stopCoordinator } from "../test-support/coordinator.js";

for (const phase of ["before registration", "after writer release"]) {
  test("offline cleanup waits for child exit " + phase, {
    skip: !sqliteAvailable(), timeout: 15000,
  }, async t => {
    let child, home;
    t.after(() => stopCoordinator(child));
    await t.test("fallback can outlive the CLI command", async fixture => {
      home = coordinatorHome(fixture, "memro-offline-writer-");
      const hooks = path.join(home, ".memro", "hooks");
      fs.mkdirSync(hooks, { recursive: true });
      const script = path.join(hooks, "memro-local.mjs");
      // Widen both windows around the real SQLite writer lifetime. The
      // registration is deliberately absent or stale during teardown.
      fs.writeFileSync(script, `
        import fs from "node:fs";
        import { acquireWriter } from "${new URL("../src/light-store.js", import.meta.url).href}";
        const release = acquireWriter(".memro");
        const file = ".memro/local.json";
        if (process.env.PHASE === "before registration") {
          setTimeout(() => fs.writeFileSync(file, "{}"), 100);
          setInterval(() => {}, 1000);
        } else {
          fs.writeFileSync(file, "{}");
          release();
          process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
          setTimeout(() => process.exit(0), 5000);
        }
        process.send("ready");
      `);
      child = spawn(process.execPath, [script], {
        cwd: home, detached: true, stdio: ["ignore", "ignore", "inherit", "ipc"],
        env: { ...process.env, PHASE: phase }, timeout: 12000,
      });
      child.unref();
      const [ready] = await once(child, "message");
      assert.equal(ready, "ready");
    });
    assert.ok(child.exitCode !== null || child.signalCode !== null, "child still alive at home removal");
    assert.equal(fs.existsSync(home), false);
  });
}

test("the CLI fixture reaps a real detached fallback before returning", { skip: !sqliteAvailable() }, async t => {
  const home = coordinatorHome(t, "memro-offline-fallback-");
  const dir = path.join(home, ".memro");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "credentials.json"), '{"mode":"local"}');
  fs.writeFileSync(path.join(dir, "local.json"), '{"enabled":true}');
  execFileSync(process.execPath, [
    fileURLToPath(new URL("../test-support/offline-cli.js", import.meta.url)), "remember", "Fixture decision",
  ], { cwd: home, env: { ...process.env, MEMRO_LOCAL_PORT: "0" }, timeout: 20000 });
  const { port } = JSON.parse(fs.readFileSync(path.join(dir, "local.json"), "utf8"));
  assert.ok(Number.isInteger(port) && port > 0 && port !== 47817);
  await assert.rejects(fetch("http://127.0.0.1:" + port + "/health", {
    redirect: "error", signal: AbortSignal.timeout(2000),
  }), error => error.cause?.code === "ECONNREFUSED");
});
