// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync } from "../src/child.js";
import { openLightStore, sqliteAvailable } from "../src/light-store.js";
import { memoryFile, readLocal, serve } from "../src/local.js";
import { readServer } from "../src/doctor.js";
import { fitRecallBudget, liteResults } from "../src/mcp-local.js";
import { CLIENTS } from "../src/clients.js";

const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
const call = (name, args = {}) => ({ method: "tools/call", params: { name, arguments: args } });

test("Lite preserves server identifiers without inventing scope for Docker results", () => {
  const { results } = liteResults({ results: [
    { memory_id: "docker", content: "a" }, { id: "project", project_id: "p", content: "b" },
    { id: "global", project_id: "", content: "c" },
  ] }, 3);
  assert.deepEqual(results.map(row => row.id), ["docker", "project", "global"]);
  assert.ok(!("scope" in results[0]) && !("scope" in results[1]));
  assert.equal(results[2].scope, "global");
  const page = Array(50).fill({ memory_id: "d", content: "duplicate" });
  assert.equal(liteResults({ results: page }, 50).truncated, true);
  assert.equal(liteResults({ results: page, more: false }, 50).truncated, undefined);
});

test("offline connect installs a local MCP server and new sessions recall acknowledged memories", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro offline mcp "));
  const previous = process.env;
  process.env = { ...previous, HOME: home, USERPROFILE: home, MEMRO_HOME: home, APPDATA: home, XDG_CONFIG_HOME: home,
    CODEX_HOME: path.join(home, ".codex"), OPENCODE_CONFIG_DIR: path.join(home, "opencode"), MEMRO_DISABLE_AUTO_UPDATE: "1" };
  for (const key of ["MEMRO_API_KEY", "MEMRO_API_URL", "MEMRO_HOOKS_DIR", "COPILOT_HOME"]) delete process.env[key];
  let server;
  t.after(() => {
    server?.close();
    fs.rmSync(path.join(home, ".memro", "local.json"), { force: true });
    process.env = previous;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });
  const options = { cwd: home, env: process.env, encoding: "utf8", timeout: 30000 };
  execFileSync(process.execPath, [cli, "connect", "--offline", "--no-hooks", "--client", CLIENTS.map(c => c.id).join(",")], options);
  for (const client of CLIENTS) {
    const config = fs.readFileSync(client.file("user", home), "utf8");
    assert.match(config, /memro-mcp.mjs/, client.id);
    assert.equal(readServer(client.file("user", home))?.offline, true, client.id);
    assert.doesNotMatch(config, /memro_sk_|mcp-remote|https:\/\/mcp.memro/);
    const rules = client.rules?.("user", home);
    if (rules) assert.match(fs.readFileSync(rules, "utf8"), /remember/);
  }
  const entry = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")).mcpServers.memro;
  assert.equal(entry.type, "stdio");
  const duplicates = [...Array(55).fill("zirconium"), ...Array.from({ length: 50 }, (_, i) => "zirconium fact " + i)];
  const seed = openLightStore(memoryFile());
  try {
    duplicates.forEach((content, i) => seed.insert({
      content, project_id: "duplicates", id: String(i), created_at: new Date(i).toISOString(),
    }));
  } finally { seed.close(); }
  server = await serve({ port: 0, cloud: null });
  const run = (args, ...messages) => new Promise((resolve, reject) => {
    const child = execFile(entry.command, args, options, (err, out) => {
      if (err) return reject(err);
      try { resolve(out.trim().split("\n").map(line => JSON.parse(line))); } catch (error) { reject(error); }
    });
    const init = { method: "initialize", params: { protocolVersion: "2025-06-18" } };
    child.stdin.end([init, { method: "notifications/initialized" }, { method: "tools/list" }, ...messages]
      .map((message, id) => JSON.stringify({ jsonrpc: "2.0", ...(id === 1 ? {} : { id }), ...message })).join("\n") + "\n");
  });
  const resource = "shop/src/cart.js";
  const [init, list, saved, lease, board, released] = await run(entry.args,
    call("remember", { content: "Invoices round to whole cents", project_id: "shop", holder_session: "codex:1234abcd" }),
    call("claim_task", { resource, intent: "fix totals" }), call("get_active_work"), call("release_task", { resource }));
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(list.result.tools.length, 5);
  const body = response => JSON.parse(response.result.content[0].text);
  assert.ok(body(saved).id);
  assert.equal(body(lease).granted, true);
  assert.ok(body(board).claims.some(c => c.resource === resource));
  assert.equal(body(released).released, true);

  const keyed = call("remember", { save_id: "c760a1fe-beef-4321-abcd-0123456789ab", content: "Idempotent", project_id: "retry" });
  const [, , first] = await run(entry.args, keyed);
  const [, , replay] = await run([...entry.args, "--tools=lite"], keyed);
  assert.equal(body(replay).id, body(first).id);
  assert.equal(body(replay).replayed, true);

  const holder_session = "codex:feedbeef";
  const routes = server.coordinator.routes;
  routes["POST /coordination/handoff"]({ resource, session_id: "other", summary: "one" });
  const [, , offered] = await run(entry.args, call("claim_task", { resource, intent: "follow up", holder_session }));
  const { lease_id, handoff_id } = body(offered);
  assert.ok(lease_id && handoff_id);
  const [, , confirmed] = await run(entry.args, call("release_task", { resource, holder_session, lease_id, handoff_id }));
  assert.equal(body(confirmed).released, true);
  assert.equal(server.coordinator.snapshot().handoffs.length, 0);

  const liteLookup = limit => call("recall", { project_id: "duplicates", query: "zirconium", limit });
  const batch = await run([...entry.args, "--tools=lite"], liteLookup(), liteLookup(50));
  const short = body(batch.at(-2)), page = body(batch.at(-1));
  assert.equal(new Set(short.results.map(row => row.content)).size, 3);
  assert.equal(short.more, true);
  assert.equal(page.results.length, 50);
  assert.equal(page.more, true);
  const [, , hit, miss, invalid, globalOnly, oversized] = await run([cli, "mcp"], call("recall", { query: "invoices", project_id: "shop" }),
    call("recall", { query: "invoices", project_id: "other" }), call("remember", { content: " " }),
    call("recall", { query: "invoices" }), call("remember", { content: "x".repeat(10001) }));
  assert.equal(body(hit).results[0].content, "Invoices round to whole cents");
  assert.equal(body(hit).results[0].saved_by, "codex:1234abcd");
  assert.equal(body(hit).results[0].session_id, "7b2f7911-206b-508b-80fc-8db398593a25");
  const [, , , , , lookup] = await run([cli, "mcp"],
    call("remember", { content: "Currency taxes round down", holder_session: "codex:1234abcd" }),
    call("remember", { content: "Default currency is USD" }), call("remember", { content: "Currency code is uppercase" }),
    call("recall", { query: "currency" }));
  const rows = body(lookup).results;
  const same = rows.find(row => row.content.includes("taxes"));
  assert.equal(same.session_id, body(hit).results[0].session_id);
  const fallback = rows.filter(row => row.saved_by?.startsWith("mcp-window:"));
  assert.equal(fallback.length, 2);
  assert.ok(fallback[0].session_id);
  assert.equal(fallback[0].session_id, fallback[1].session_id);
  assert.deepEqual(body(miss).results, []);
  assert.equal(invalid.result.isError, true);
  assert.equal(oversized.result.isError, true);
  assert.deepEqual(body(globalOnly).results, []);

  const boundary = "compass " + "a".repeat(9991) + "🧭";
  const [, , validUnicode, tooLong, readBack] = await run(entry.args,
    call("remember", { content: boundary, project_id: "unicode" }),
    call("remember", { content: boundary + "!", project_id: "unicode" }),
    call("recall", { query: "compass", project_id: "unicode" }));
  assert.ok(!validUnicode.result.isError);
  assert.equal(tooLong.result.isError, true);
  assert.equal(body(readBack).results.length, 1);
  assert.equal(body(readBack).results[0].content, boundary);

  // A top-ranked long note must not crowd out shorter complete facts.
  const note = "東京 " + "zirconium ".repeat(900);
  const fact = '東京 zirconium code is "A1"';
  const args = { query: "zirconium", project_id: "shop" };
  const [, , , , , full, small, tiny, invalidBudget] = await run(entry.args,
    call("remember", { content: fact, project_id: "shop", holder_session: "codex:1234abcd" }),
    call("remember", { content: fact, project_id: "shop", holder_session: "codex:1234abcd" }),
    call("remember", { content: note, project_id: "shop" }),
    call("recall", args), call("recall", { ...args, token_budget: 200 }),
    call("recall", { ...args, token_budget: 16 }), call("recall", { ...args, token_budget: -1 }));
  assert.equal(body(full).results.length, 3);
  assert.equal(body(full).results[0].content, note.trim());
  assert.deepEqual(body(small).results.map(row => row.content), [fact]);
  assert.equal(body(small).results[0].saved_by, "codex:1234abcd");
  assert.ok(body(small).results[0].id);
  assert.equal(body(small).budget_exceeded, true);
  const size = response => Buffer.byteLength(response.result.content[0].text);
  t.diagnostic(`Local recall fixture: ${size(full)} bytes full, ${size(small)} bytes budgeted`);
  assert.ok(size(small) <= 4 * 200);
  assert.deepEqual(body(tiny), { results: [], budget_exceeded: true });
  assert.equal(invalidBudget.result.isError, true);

  if (sqliteAvailable()) {
    const store = openLightStore(memoryFile());
    try {
      store.db.exec("CREATE TRIGGER reject BEFORE INSERT ON notes BEGIN SELECT RAISE(ABORT, 'disk full'); END");
      const [, , failed] = await run(entry.args, call("remember", { content: "uncommittedtoken", project_id: "fault" }));
      assert.equal(failed.result.isError, true);
    } finally {
      store.db.exec("DROP TRIGGER IF EXISTS reject");
      store.close();
    }
  }

  // Restart from the installed entry point with no CLI or package lookup.
  // Reuse this fixture's ephemeral port and remove its home at teardown.
  server.close();
  server = null;
  // The in-process listener stopped, but its PID is the still-live test
  // runner. Model a stopped daemon, not a sandbox blocking a live one.
  fs.writeFileSync(path.join(home, ".memro", "local.json"), JSON.stringify({ ...readLocal(), pid: undefined }));
  const [, , restarted, rejected] = await run(entry.args,
    call("recall", { query: "invoices", project_id: "shop" }),
    call("recall", { query: "uncommittedtoken", project_id: "fault" }));
  assert.deepEqual(body(rejected).results, []);
  assert.equal(body(restarted).results[0].id, body(saved).id);
  const { pid, port } = readLocal();
  assert.ok(pid > 0 && pid !== process.pid);
  if (process.env.MEMRO_TEST_LIGHT_ASSETS && sqliteAvailable()) {
    const { modelDir } = await import("../src/light-model.js");
    const root = path.join(home, ".memro");
    fs.cpSync(process.env.MEMRO_TEST_LIGHT_ASSETS, modelDir(root), { recursive: true });
    const change = [cli, "embeddings", "use", "local", "--model", "bge-small-en-v1.5"];
    await run(entry.args, call("remember", { project_id: "ship", content: "never deploy on Fridays" }));
    const output = execFileSync(process.execPath, [...change, "--yes"], options);
    assert.match(output, /background/);
    const end = Date.now() + 30000;
    let found;
    while (Date.now() < end) {
      const [, , recalled] = await run(entry.args, call("recall", { query: "when can we release?", project_id: "ship" }));
      found = body(recalled);
      if (found.results.length) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(found.search_mode, "hybrid");
    assert.equal(found.results[0]?.content, "never deploy on Fridays");
    assert.equal(readLocal().pid, pid, "the same installed coordinator picks up changes");
  }
  fs.rmSync(path.join(home, ".memro", "local.json"), { force: true });
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const health = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (!health) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail("the coordinator outlived its registration");
});

test("recall budgets include UTF-8, JSON escapes and provenance without merging distinct facts", () => {
  const base = { content: '東京 "A"\n'.repeat(5), project_id: "shop", saved_by: "agent-a" };
  const rows = [base, { ...base, content: base.content.toLowerCase() },
    { ...base, project_id: "" }, { ...base, saved_by: "agent-b" }];
  const exact = Math.ceil(Buffer.byteLength(JSON.stringify({ results: rows })) / 4);
  const candidates = [{ ...base, is_superseded: true, content: "obsolete" }, ...rows, { ...base }];
  assert.deepEqual(fitRecallBudget(candidates, exact), { results: rows });
  for (let budget = 16; budget < exact; budget++) {
    const packed = fitRecallBudget(candidates, budget);
    assert.equal(packed.budget_exceeded, true);
    assert.ok(Buffer.byteLength(JSON.stringify(packed)) <= 4 * budget);
  }
});

test("Docker MCP refuses other accounts, stale ports and redirects without exposing the key", async t => {
  const { createServer } = await import("node:http");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-mcp-stack-"));
  const folder = path.join(home, ".memro");
  fs.mkdirSync(path.join(folder, "stack"), { recursive: true });
  const env = { ...process.env, MEMRO_HOME: home, MEMRO_KEYCHAIN: "off" };
  delete env.MEMRO_API_KEY;
  delete env.MEMRO_API_URL;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(302, { location: "/unexpected" });
    res.end();
  });
  t.after(() => {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const api_url = "http://127.0.0.1:" + port;
  const api_key = "test-only-never-echo";
  const settings = path.join(folder, "stack", "settings.json");
  const credentials = path.join(folder, "credentials.json");
  const probe = () => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cli, "mcp"], { env, cwd: home, timeout: 15000 }, (err, out) => {
      if (err) return reject(err);
      resolve(out);
    });
    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, ...call("get_active_work") }) + "\n");
  });
  async function refused() {
    const out = await probe();
    assert.equal(JSON.parse(out).result.isError, true);
    assert.ok(!out.includes(api_key));
  }
  fs.writeFileSync(credentials, JSON.stringify({ api_url, api_key }));
  await refused();
  fs.writeFileSync(credentials, JSON.stringify({ api_url, api_key, local_stack: "one" }));
  for (const value of [{ port, project: "two" }, { port: port + 1, project: "one" }]) {
    fs.writeFileSync(settings, JSON.stringify(value));
    await refused();
  }
  assert.deepEqual(requests, []);
  fs.writeFileSync(settings, JSON.stringify({ port, project: "one" }));
  await refused();
  assert.deepEqual(requests, ["/coordination/active"]);
});

test("local server saves require an ID in both CLI and MCP, without retrying", async t => {
  const { createServer } = await import("node:http");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-stack-save-"));
  const folder = path.join(home, ".memro");
  fs.mkdirSync(path.join(folder, "stack"), { recursive: true });
  const env = { ...process.env, MEMRO_HOME: home, MEMRO_KEYCHAIN: "off", MEMRO_DISABLE_AUTO_UPDATE: "1" };
  delete env.MEMRO_API_KEY;
  delete env.MEMRO_API_URL;
  const writes = [];
  let reply = "{}";
  const server = createServer((req, res) => {
    writes.push(req.method + " " + req.url);
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(reply);
  });
  t.after(() => {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  fs.writeFileSync(path.join(folder, "stack", "settings.json"), JSON.stringify({ port, project: "one" }));
  fs.writeFileSync(path.join(folder, "credentials.json"), JSON.stringify({
    api_url: "http://127.0.0.1:" + port, api_key: "test-only", local_stack: "one",
  }));
  const run = mcp => new Promise(resolve => {
    const args = mcp ? ["mcp"] : ["remember", "Keep cents"];
    const child = execFile(process.execPath, [cli, ...args], { env, cwd: home, timeout: 15000 }, (err, out, stderr) => {
      resolve({ err, out, stderr });
    });
    child.stdin.end(mcp ? JSON.stringify({ jsonrpc: "2.0", id: 1, ...call("remember", { content: "Keep cents" }) }) + "\n" : "");
  });
  for (const response of ["{}", "", '{"id":"  "}']) {
    reply = response;
    const [command, mcp] = await Promise.all([run(false), run(true)]);
    assert.ok(command.err);
    assert.doesNotMatch(command.out, /Remembered/);
    assert.match(command.stderr + command.out, /check .*recall before retrying/i);
    assert.ifError(mcp.err);
    assert.equal(JSON.parse(mcp.out).result.isError, true);
    assert.match(mcp.out, /check .*recall before retrying/i);
  }
  reply = '{"id":"saved","deduplicated":true}';
  const [command, mcp] = await Promise.all([run(false), run(true)]);
  assert.ifError(command.err);
  assert.match(command.out, /Remembered/);
  assert.ifError(mcp.err);
  assert.equal(JSON.parse(JSON.parse(mcp.out).result.content[0].text).id, "saved");
  assert.deepEqual(writes, Array(8).fill("POST /memory"));
});
