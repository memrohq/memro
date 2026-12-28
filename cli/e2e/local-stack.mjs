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
env.CODEX_HOME = path.join(home, ".codex");
delete env.MEMRO_HOOKS_DIR;
delete env.MEMRO_API_KEY;
delete env.MEMRO_API_URL;
const opts = { cwd: home, env, encoding: "utf8", timeout: 330000 };
const run = (...args) => execFileSync(process.execPath, [cli, ...args], opts);
const credentials = () => JSON.parse(fs.readFileSync(path.join(home, ".memro", "credentials.json")));
try {
  const remote = path.join(home, ".claude.json");
  const original = JSON.stringify({ mcpServers: { memro: { type: "http", url: "https://example.invalid/mcp" } } });
  fs.writeFileSync(remote, original);
  run("local", "up", "--client", "codex,claude-code");
  assert.equal(fs.readFileSync(remote, "utf8"), original);
  assert.ok(fs.existsSync(path.join(env.CODEX_HOME, "hooks.json")));
  assert.match(fs.readFileSync(path.join(env.CODEX_HOME, "AGENTS.md"), "utf8"), /recall/);
  assert.match(run("local", "status"), /Local server running/);
  const first = credentials();
  const config = fs.readFileSync(path.join(env.CODEX_HOME, "config.toml"), "utf8");
  assert.match(config, /memro-mcp.mjs/);
  assert.doesNotMatch(config, /memro_sk_|mcp.memro.co/);
  const entry = path.join(home, ".memro", "hooks", "memro-mcp.mjs");
  function window(...calls) {
    const input = calls.map(([name, args], id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
      params: { name, arguments: args || {} } })).join("\n") + "\n";
    return execFileSync(process.execPath, [entry], { ...opts, input }).trim().split("\n").map(line => {
      const { result } = JSON.parse(line);
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    });
  }
  const file = { resource: "repo/cart.go", intent: "edit cart" };
  const [memory, lease] = window(["remember", { content: "Freight charges round up", project_id: "shop" }],
    ["claim_task", file]);
  assert.ok(memory.id);
  assert.equal(lease.granted, true);
  const [found, conflict, active] = window(["recall", { query: "Freight", project_id: "shop" }],
    ["claim_task", file], ["get_active_work"]);
  assert.ok(found.results.some(item => item.memory_id === memory.id));
  assert.match(found.results[0].saved_by, /^mcp-window:/);
  const [other] = window(["recall", { query: "Freight", project_id: "other" }]);
  assert.equal(other.results.length, 0);
  assert.equal(conflict.granted, false);
  assert.ok(active.claims.some(item => item.resource === file.resource));
  const [held, released] = window(["claim_task", { ...file, resource: "repo/other.go" }],
    ["release_task", { resource: "repo/other.go" }]);
  assert.ok(held.granted && released.released);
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
  assert.ok(window(["recall", { query: "Freight", project_id: "shop" }])[0].results.some(item => item.memory_id === memory.id));
  assert.match(run("recall", "Quartz"), /Quartz invoice deployment uses pnpm/);
  console.log("Local stack passed tool setup, MCP sessions, project isolation, competing claims, restart and recall.");
} finally {
  const spec = path.join(dir, "compose.json");
  if (fs.existsSync(spec)) {
    const { project } = JSON.parse(fs.readFileSync(path.join(dir, "settings.json")));
    assert.match(project, /^memro-[0-9a-f]{16}$/);
    execFileSync("docker", ["compose", "--project-name", project, "--file", spec, "down", "--volumes"], { ...opts, cwd: dir });
  }
  fs.rmSync(home, { recursive: true, force: true });
}
