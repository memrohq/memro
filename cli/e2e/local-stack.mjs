// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Run with MEMRO_LOCAL_IMAGE set to a build containing memro-api local-init.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "../src/child.js";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-stack-smoke-"));
const dir = path.join(home, ".memro", "stack");
const env = { ...process.env, MEMRO_HOME: home, MEMRO_KEYCHAIN: "off", MEMRO_NO_UPDATE_CHECK: "1" };
delete env.MEMRO_API_KEY;
delete env.MEMRO_API_URL;
const opts = { cwd: home, env, encoding: "utf8", timeout: 330000 };
const run = (...args) => execFileSync(process.execPath, [cli, ...args], opts);
const credentials = () => JSON.parse(fs.readFileSync(path.join(home, ".memro", "credentials.json")));
try {
  run("local", "up");
  assert.match(run("local", "status"), /Local server running/);
  const first = credentials();
  run("remember", "Quartz invoice deployment uses pnpm");
  const claim = async session_id => {
    const res = await fetch(first.api_url + "/coordination/claim", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + first.api_key, "Content-Type": "application/json" },
      body: JSON.stringify({ session_id, resource: "repo/invoice.go", intent: "edit" }),
    });
    assert.ok(res.ok);
    return (await res.json()).granted;
  };
  assert.equal(await claim("codex:alpha"), true);
  assert.equal(await claim("codex:beta"), false);
  run("local", "down");
  assert.match(run("local", "status"), /stopped/);
  run("local", "up");
  assert.equal(credentials().agent_id, first.agent_id);
  assert.match(run("recall", "Quartz"), /Quartz invoice deployment uses pnpm/);
  console.log("Local stack passed startup, competing claims, restart and recall.");
} finally {
  const spec = path.join(dir, "compose.json");
  if (fs.existsSync(spec)) {
    const { project } = JSON.parse(fs.readFileSync(path.join(dir, "settings.json")));
    assert.match(project, /^memro-[0-9a-f]{16}$/);
    execFileSync("docker", ["compose", "--project-name", project, "--file", spec, "down", "--volumes"], { ...opts, cwd: dir });
  }
  fs.rmSync(home, { recursive: true, force: true });
}
