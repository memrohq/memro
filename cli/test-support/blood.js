// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { spawn } from "../src/child.js";
import { ensureBackup } from "../src/local-fast.js";
import { lightDatabase, openLightStore } from "../src/light-store.js";

export async function startBlood(home, failSave, stops, settings = {}) {
  const dir = path.join(home, ".memro");
  const file = path.join(dir, "local-memory.json");
  const cfg = path.join(dir, "local.json");
  const fault = path.join(dir, "local-state.json.fail");
  if (!fs.existsSync(lightDatabase(file))) openLightStore(file).close();
  await ensureBackup(lightDatabase(file));
  fs.writeFileSync(path.join(dir, "credentials.json"), '{"mode":"local"}');
  fs.writeFileSync(cfg, JSON.stringify({ ...settings, enabled: true, engine: "blood" }));
  if (failSave) fs.writeFileSync(fault, "");
  else fs.rmSync(fault, { force: true });
  const bin = process.env[failSave ? "MEMRO_BLOOD_FAULT_BINARY" : "MEMRO_BLOOD_TEST_BINARY"];
  const child = spawn(bin, ["--offline"], {
    cwd: home, stdio: "inherit",
    env: { HOME: home, USERPROFILE: home, MEMRO_HOME: home, MEMRO_LOCAL_PORT: "0", SystemRoot: process.env.SystemRoot },
  });
  const exit = once(child, "exit");
  const crash = async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await exit;
  };
  stops.push(crash);
  for (let i = 0; i < 500; i++) {
    const settings = JSON.parse(fs.readFileSync(cfg, "utf8"));
    if (settings.pid === child.pid && child.pid) return { ...settings, crash };
    if (child.exitCode !== null) throw Error("Blood startup failed: " + child.exitCode);
    await wait(20);
  }
  throw Error("Blood startup timed out");
}
