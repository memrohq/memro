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
// Inherit Docker context and PATH, never the caller's agent or Memro identity.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(MEMRO_|HERDR_|CLAUDE_CODE_SESSION_ID|CODEX_THREAD_ID|OPENAI_API_KEY|VOYAGE_API_KEY)/.test(name)));
Object.assign(env, { MEMRO_HOME: home, MEMRO_KEYCHAIN: "off", MEMRO_NO_UPDATE_CHECK: "1",
  CODEX_HOME: path.join(home, ".codex"), XDG_CONFIG_HOME: path.join(home, ".config") });
for (const name of ["MEMRO_LOCAL_IMAGE", "MEMRO_E2E_LOCAL_MODEL"]) {
  if (process.env[name]) env[name] = process.env[name];
}
const opts = { cwd: home, env, encoding: "utf8", timeout: 330000 };
const run = (...args) => execFileSync(process.execPath, [cli, ...args], opts);
const credentials = () => JSON.parse(fs.readFileSync(path.join(home, ".memro", "credentials.json")));
try {
  const remote = path.join(home, ".claude.json");
  const original = JSON.stringify({ mcpServers: { memro: { type: "http", url: "https://example.invalid/mcp" } } });
  fs.writeFileSync(remote, original);
  const localModel = env.MEMRO_E2E_LOCAL_MODEL === "1";
  const started = run("local", "up", "--client", "codex,claude-code", "--embeddings", localModel ? "local" : "keywords");
  if (localModel) assert.match(started, /local with keyword fallback/);
  assert.equal(fs.readFileSync(remote, "utf8"), original);
  assert.ok(fs.existsSync(path.join(env.CODEX_HOME, "hooks.json")));
  assert.match(fs.readFileSync(path.join(env.CODEX_HOME, "AGENTS.md"), "utf8"), /recall/);
  const status = run("local", "status");
  assert.match(status, /Local server running/);
  assert.match(status, localModel ? /bge-small-en-v1.5-q8_0/ : /keyword search/);
  assert.match(run("embeddings", "status"), localModel ? /No local memories yet/ : /keyword search/);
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
  const [small, enough] = window(
    ["recall", { query: "Freight", project_id: "shop", token_budget: 16 }],
    ["recall", { query: "Freight", project_id: "shop", token_budget: 512 }]);
  assert.deepEqual(small, { results: [], budget_exceeded: true });
  assert.equal(enough.results[0].memory_id, memory.id);
  assert.equal(enough.results[0].saved_by, found.results[0].saved_by);
  const [other] = window(["recall", { query: "Freight", project_id: "other" }]);
  assert.equal(other.results.length, 0);
  assert.equal(conflict.granted, false);
  assert.ok(active.claims.some(item => item.resource === file.resource));
  const [held, released] = window(["claim_task", { ...file, resource: "repo/other.go" }],
    ["release_task", { resource: "repo/other.go" }]);
  assert.ok(held.granted && released.released);
  run("remember", "Quartz invoice deployment uses pnpm");
  // Do not reuse a pooled socket across Compose down/up.
  const claim = async session_id => {
    const res = await fetch(first.api_url + "/coordination/claim", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Connection: "close", Authorization: "Bearer " + first.api_key, "Content-Type": "application/json" },
      body: JSON.stringify({ session_id, resource: "repo/invoice.go", intent: "edit" }),
    });
    assert.ok(res.ok);
    return (await res.json()).granted;
  };
  assert.equal(await claim("codex:alpha"), true);
  assert.equal(await claim("codex:beta"), false);
  const { project } = JSON.parse(fs.readFileSync(path.join(dir, "settings.json")));
  async function waitForVectors(expected) {
    const deadline = Date.now() + 15000;
    let vectors;
    do {
      vectors = execFileSync("docker", ["compose", "-p", project, "-f", path.join(dir, "compose.json"),
        "exec", "-T", "db", "psql", "-U", "postgres", "-Atc",
        "SELECT count(*) FROM memory_embeddings WHERE model='bge-small-en-v1.5-q8_0' AND dims=384"], opts).trim();
      if (vectors === String(expected)) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    } while (Date.now() < deadline);
    assert.equal(vectors, String(expected));
  }
  if (localModel) {
    await waitForVectors(2);
    assert.match(run("embeddings", "status"), /2 of 2 memories indexed .*100% coverage/);
    const [semantic] = window(["recall", { query: "delivery fees", project_id: "shop" }]);
    assert.ok(semantic.results.some(item => item.memory_id === memory.id && item.similarity > 0));
    console.log("Verified two 384-dimensional vectors and a semantic-only match.");
    execFileSync("docker", ["compose", "-p", project, "-f", path.join(dir, "compose.json"), "stop", "embedder"], opts);
    assert.match(run("local", "status"), /embedder stopped/i);
    run("remember", "Zircon recovery protocol");
    assert.match(run("embeddings", "status"), /2 of 3 memories indexed .*1 remaining/);
    assert.match(run("recall", "Zircon"), /Zircon recovery protocol/);
    assert.equal(await claim("codex:gamma"), false);
    console.log("Verified keyword fallback and claim conflict with the model stopped.");
  }
  // Exercise installed hooks against the local API across a server restart.
  const lead = "claude-code:aaaa1111", worker = "codex:bbbb2222";
  const task = (session, ...args) => JSON.parse(run("task", "--from", session, ...args));
  const assigned = task(lead, "add", "Check invoice delivery", "--repo", "shop", "--base", "main",
    "--brief", "Validate invoices", "--assign", worker);
  assert.equal(assigned.assignee, worker);
  run("local", "down");
  assert.match(run("local", "status"), /stopped/);
  run("local", "up");
  assert.equal(credentials().agent_id, first.agent_id);
  function hook(session, event) {
    const [tool, id] = session.split(":");
    const input = JSON.stringify({ session_id: id + "-1234-4321-9876-123456789012", cwd: home,
      hook_event_name: event, ...(event === "SessionStart" ? { source: "compact" } :
        { tool_name: "Read", tool_input: { file_path: "README.md" } }) });
    const raw = execFileSync(process.execPath, [path.join(path.dirname(entry), "memro-hook.mjs"), tool],
      { ...opts, input, timeout: 15000 });
    const reply = JSON.parse(raw || "{}");
    return (event === "Stop" ? reply.systemMessage : reply.hookSpecificOutput?.additionalContext) || "";
  }
  assert.ok(hook(worker, "Stop").includes(assigned.id), "worker missed the assignment after restart");
  task(worker, "done", assigned.id, "--note", "Invoice delivery verified");
  assert.ok(hook(lead, "PreToolUse").includes("Invoice delivery verified"), "lead missed the result");
  assert.ok(!hook(lead, "PreToolUse").includes("Invoice delivery verified"), "duplicate delivery");
  console.log("Verified local task pickup after restart and one-time result delivery.");
  // Simulate the dispatcher's API calls without running a model. Use the real
  // CLI and installed hooks for the reviewer and the compacted worker.
  const review = task(lead, "add", "Rank catalog items", "--repo", "shop", "--base", "main",
    "--brief", "Adjust catalog order", "--assign", worker, "--machine", "host-a", "--review", "agent");
  async function post(route, body) {
    const res = await fetch(first.api_url + "/coordination/" + route, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Connection: "close", Authorization: "Bearer " + first.api_key, "X-Session-Id": worker, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.ok(res.ok, route + " returned " + res.status);
    return res.json();
  }
  await post("workers", { worker_id: "stack-test", machine: "host-a", repos: ["shop"], slots_free: 1,
    tools: [{ kind: "codex", model: "test", can_commit: true, sandbox: "gvisor" }] });
  const route = "tasks/" + review.id;
  const claimed = await post(route + "/claim", { machine: "host-a", session: worker, idempotency_key: "stack-claim" });
  const { attempt_id } = claimed.attempt;
  async function submit(commit) {
    await post(route + "/transition", { to: "running", attempt_id });
    const tests = { command: "go test ./...", status: "passed", exit_code: 0, summary: "passed" };
    const verification = { commit, base: "base123", is_descendant: true, diff_files: ["rank.go"], tests,
      verified_by: "memrod@host-a", at: new Date().toISOString() };
    await post(route + "/transition", { to: "review_required", attempt_id,
      result: { branch: "codex/rank", commit, tests, summary: "ready", verification } });
    assert.ok(hook(lead, "PreToolUse").includes(review.id + " (Rank catalog items) is ready for review"));
  }
  await submit("abc123");
  const feedback = "Prefer items in stock";
  task(lead, "changes", review.id, feedback);
  assert.ok(hook(worker, "PreToolUse").includes(feedback), "missing reviewer message");
  const recovered = hook(worker, "SessionStart");
  assert.ok(recovered.includes(feedback) && recovered.includes("abc123"), "lost correction after compaction");
  await submit("def456");
  const revised = hook(worker, "SessionStart");
  assert.ok(!revised.includes(feedback) && revised.includes("def456") && revised.includes("review_required"),
    "incorrect recovery after correction");
  console.log("Verified local review, correction recovery and resubmission.");
  if (localModel) {
    assert.match(run("local", "status"), /bge-small-en-v1.5-q8_0/);
    await waitForVectors(3);
    assert.match(run("embeddings", "status"), /3 of 3 memories indexed .*100% coverage/);
    const [backfilled] = window(["recall", { query: "disaster restoration" }]);
    assert.ok(backfilled.results.some(item => item.content === "Zircon recovery protocol" && item.similarity > 0));
    console.log("Verified semantic recall of a note written during the outage.");
  }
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
