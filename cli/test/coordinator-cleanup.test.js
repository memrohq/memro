// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { spawn } from "../src/child.js";
import { sqliteAvailable } from "../src/light-store.js";
import { coordinatorHome, stopCoordinator } from "../test-support/coordinator.js";

test("fixture cleanup retires the offline writer before removing its home", {
  skip: !sqliteAvailable(), timeout: 15000,
}, async t => {
  let child, exited, home;
  t.after(() => stopCoordinator(child));
  await t.test("a fallback still holds the coordinator lock", async fixture => {
    home = coordinatorHome(fixture, "memro-offline-writer-");
    const dir = path.join(home, ".memro");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "local.json"), "{}");
    // Use the daemon's real lock and registration-removal protocol. Check
    // ordering in the child while it still holds the database open, even
    // on platforms that let the parent unlink an open database.
    child = spawn(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import { acquireWriter } from "${new URL("../src/light-store.js", import.meta.url).href}";
      import path from "node:path";
      const dir = path.join(process.env.MEMRO_HOME, ".memro");
      const release = acquireWriter(dir);
      process.send("ready");
      const timer = setInterval(() => {
        if (fs.existsSync(path.join(dir, "local.json"))) return;
        clearInterval(timer);
        process.exitCode = fs.existsSync(path.join(dir, "local-writer.sqlite")) ? 0 : 1;
        release();
        process.disconnect();
      }, 50);
    `], { stdio: ["ignore", "ignore", "inherit", "ipc"], signal: t.signal });
    exited = once(child, "exit");
    assert.deepEqual((await once(child, "message"))[0], "ready");
  });
  assert.equal((await exited)[0], 0, "fixture removed the database while the writer was running");
  assert.equal(fs.existsSync(home), false);
});
