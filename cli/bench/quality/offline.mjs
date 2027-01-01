// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "../../src/child.js";
import { readServer } from "../../src/doctor.js";
import { acquireWriter, sqliteAvailable } from "../../src/light-store.js";
import { ensureBackup } from "../../src/local-fast.js";
import { waitForCoordinator } from "../../test-support/coordinator.js";
import { percentile } from "./recall.mjs";

const cli = fileURLToPath(new URL("../../bin/memro.js", import.meta.url));
const round = ms => +ms.toFixed(2);
const summary = ms => ({ samples: ms.length, p50Ms: percentile(ms, .5),
  p95Ms: percentile(ms, .95), p99Ms: percentile(ms, .99) });

function profile(home) {
  const cwd = path.join(home, "shop"), dir = path.join(home, ".memro"), hooks = path.join(dir, "hooks");
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  const env = { HOME: home, USERPROFILE: home, MEMRO_HOME: home, CODEX_HOME: path.join(home, ".codex"),
    APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, TMPDIR: home, TEMP: home, TMP: home,
    MEMRO_KEYCHAIN: "off", MEMRO_LOCAL_PORT: "0", MEMRO_DISABLE_AUTO_UPDATE: "1",
    MEMRO_HOOK_WAIT_SECONDS: "0", PATH: home, SystemRoot: process.env.SystemRoot };
  // execFile waits for the child and its output pipes, including any that
  // accidentally outlive the hook. Exercise a non-interactive host.
  const run = (args, input, timeout = 20000) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, args, { cwd, env, timeout, killSignal: "SIGKILL" },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on("error", reject);
    child.stdin.end(input && JSON.stringify(input) + "\n");
  });
  return { dir, hooks, cwd, env, run };
}

async function install(p) {
  await p.run([cli, "connect", "--offline", "--client", "codex"]);
  const config = readServer(path.join(p.env.CODEX_HOME, "config.toml"));
  const launcher = path.join(p.hooks, "memro-mcp.mjs");
  assert.equal(config?.entry, launcher);
  const args = [launcher, ...(config.profile === "lite" ? ["--tools=lite"] : [])];
  return async (name, params) => {
    const text = await p.run(args, { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: params } });
    const { id, result } = JSON.parse(text);
    assert.ok(id === 1 && result && !result.isError, "Installed MCP failed " + name);
    return JSON.parse(result.content[0].text);
  };
}

async function start(p) {
  const started = performance.now();
  const server = spawn(process.execPath, [path.join(p.hooks, "memro-local.mjs")],
    { env: p.env, cwd: p.cwd, stdio: "ignore" });
  const closed = new Promise(resolve => server.once("close", resolve));
  const failed = new Promise((_, reject) => server.once("error", reject));
  const kill = async () => {
    // Only stop a process this run created, never a PID read from disk.
    if (server.pid && server.exitCode === null && !server.signalCode) server.kill("SIGKILL");
    await closed;
  };
  try {
    const file = path.join(p.dir, "local.json");
    const { port, token } = await Promise.race([waitForCoordinator(server, file), failed]);
    const base = "http://127.0.0.1:" + port;
    const nonce = randomUUID();
    const request = (route, options) => fetch(base + route, {
      redirect: "error", signal: AbortSignal.timeout(5000), ...options,
    });
    const health = await (await request("/health?nonce=" + nonce)).json();
    assert.ok(health.offline_only && health.pid === server.pid &&
      health.proof === createHmac("sha256", token).update(nonce).digest("hex"), "Unexpected coordinator");
    const call = async (route, body) => {
      const res = await request(route, { method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" } });
      assert.equal(res.status, 200, "Unexpected status for " + route);
      return res.json();
    };
    return { call, kill, readyMs: round(performance.now() - started) };
  } catch (error) {
    await kill();
    throw error;
  }
}

async function measureHooks(p, rounds) {
  const events = {
    UserPromptSubmit: { prompt: "What did we decide for the cart?" },
    PreToolUse: { tool_name: "Bash", tool_input: { command: "npm test" } },
    PostToolUse: { tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: "ok" },
  };
  const log = path.join(p.hooks, "log.jsonl");
  const offset = fs.statSync(log, { throwIfNoEntry: false })?.size ?? 0;
  const all = Object.fromEntries(Object.keys(events).map(event => [event, []]));
  for (let i = 0; i < rounds; i++) {
    for (const [event, data] of Object.entries(events)) {
      const t = performance.now();
      const stdout = await p.run([path.join(p.hooks, "memro-hook.mjs"), "codex"],
        { cwd: p.cwd, session_id: "22222222", hook_event_name: event, ...data }, 10000);
      all[event].push(performance.now() - t);
      if (stdout.trim()) JSON.parse(stdout);
    }
  }
  // Hooks can exit zero on a fallback. Require a completion for each event.
  const rows = fs.readFileSync(log).subarray(offset).toString().trim().split("\n").map(line => JSON.parse(line));
  for (const event of Object.keys(events)) {
    const handler = rows.filter(r => r.event === event && r.outcome === "hook-done").map(r => r.ms);
    assert.equal(handler.length, rounds, "Missing completed " + event);
    assert.ok(handler.every(ms => Number.isFinite(ms) && ms >= 0));
    all[event] = { process: summary(all[event]), handler: summary(handler) };
  }
  return all;
}

const project_id = "shop";
const decision = { content: "Round the cart total after discounts.", project_id };
const write = () => ({ content: "Retain the invoice receipt on retries.", project_id, save_id: randomUUID() });
const query = term => "/search?" + new URLSearchParams({ project_id, query: term });

async function claimRace(call, resource) {
  const sessions = Array.from({ length: 10 }, (_, i) => "codex:1000000" + i);
  const results = await Promise.all(sessions.map(async session_id => {
    const body = { resource, session_id, ttl_seconds: 300, intent: "Review the cart" };
    const t = performance.now();
    const result = await call("/coordination/claim", body);
    return { body, result, ms: performance.now() - t };
  }));
  const winners = results.filter(r => r.result.granted);
  assert.equal(winners.length, 1, "Overlapping ownership");
  const [{ body: owner, result: { lease_id } }] = winners;
  assert.ok(lease_id);
  const others = results.filter(r => r !== winners[0]);
  assert.ok(others.every(({ result }) => result.granted === false && result.holder_session === owner.session_id));
  return { owner: { ...owner, lease_id }, peer: others[0].body, timing: summary(results.map(r => r.ms)) };
}

async function transfer(call, { owner, peer }, p) {
  const { resource } = owner;
  const held = await call("/coordination/claim", peer);
  assert.ok(held.granted === false && held.holder_session === owner.session_id, "Lease lost on restart");
  const edit = async () => {
    const stdout = await p.run([path.join(p.hooks, "memro-hook.mjs"), "codex"], {
      cwd: p.cwd, session_id: peer.session_id.slice(6), hook_event_name: "PreToolUse", tool_name: "apply_patch",
      tool_input: { command: "*** Begin Patch\n*** Update File: cart.js\n@@\n-old\n+new\n*** End Patch" },
    });
    return stdout.trim() ? JSON.parse(stdout).hookSpecificOutput : null;
  };
  const denied = await edit();
  assert.equal(denied?.permissionDecision, "deny", "Installed hook missed a competing edit");
  assert.ok(denied.permissionDecisionReason.includes(owner.session_id));
  const summary = "Keep the rounding rule.";
  assert.ok((await call("/coordination/handoff", { ...owner, summary })).handed_off);
  const next = await call("/coordination/claim", peer);
  assert.ok(next.granted && next.lease_id && next.lease_id !== owner.lease_id && next.handoff_id);
  assert.equal(next.handoff_from, owner.session_id);
  assert.equal(next.handoff_summary, summary);
  const log = path.join(p.hooks, "log.jsonl");
  const offset = fs.statSync(log).size;
  assert.notEqual((await edit())?.permissionDecision, "deny", "New owner blocked after handoff");
  const added = fs.readFileSync(log).subarray(offset).toString().trim().split("\n").filter(Boolean).map(JSON.parse);
  assert.ok(added.some(r => r.outcome === "hook-done" && r.event === "PreToolUse" &&
    r.session === peer.session_id && r.tool === "codex"), "New owner's edit hook did not complete");
  assert.equal(fs.readFileSync(path.join(p.cwd, "cart.js"), "utf8"), "old\n");
  const done = await call("/coordination/release", { ...peer, lease_id: next.lease_id,
    handoff_ack: next.handoff_id, status: "completed" });
  assert.ok(done.released);
  assert.ok(!(await call("/coordination/active")).claims.some(c => c.resource === resource));
}

async function verify(call, note, id, original) {
  for (const [term, expected, content] of [["invoice", id, note.content], ["discounts", original, decision.content]]) {
    const { results } = await call(query(term));
    assert.deepEqual(results.map(r => [r.id, r.content, r.project_id]), [[expected, content, project_id]]);
  }
  const replay = await call("/memory", note);
  assert.ok(replay.replayed && replay.id === id && replay.stored === 2, "Lost or duplicated save receipt");
}

export async function offlineDrill({ rounds = 1 } = {}) {
  if (!sqliteAvailable()) throw Error("Use a Node version with node:sqlite for the offline drill.");
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 1000) throw Error("Rounds must be 1 to 1000.");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memro quality ")));
  let live;
  try {
    const p = profile(path.join(root, "first"));
    const t = performance.now();
    const mcp = await install(p);
    live = await start(p);
    const coldMs = live.readyMs;
    const saved = await mcp("remember", decision);
    const found = await mcp("recall", { query: "cart discounts", project_id });
    assert.ok(saved.id && found.results[0]?.id === saved.id && found.results[0].content === decision.content);
    const firstRecallMs = round(performance.now() - t);
    const hooks = await measureHooks(p, rounds);
    const reads = [];
    for (let i = 0; i < 50; i++) {
      const before = performance.now();
      const rows = await live.call(query(i % 2 ? "cart" : "discounts"));
      reads.push(performance.now() - before);
      assert.equal(rows.results[0]?.id, saved.id);
    }
    const file = path.join(p.cwd, "cart.js");
    fs.writeFileSync(file, "old\n", { flag: "wx" });
    const race = await claimRace(live.call, file.replaceAll("\\", "/"));
    const note = write();
    const receipt = await live.call("/memory", note);
    await live.kill();
    assert.ok(receipt.id);
    live = await start(p);
    const restartMs = live.readyMs;
    await verify(live.call, note, receipt.id, saved.id);
    await transfer(live.call, race, p);
    await live.kill();

    // Copy only the verified SQLite snapshot, never the original WAL, lease
    // state, registration or credentials. Reopen with a fresh installation.
    const restored = profile(path.join(root, "restored"));
    await install(restored);
    const database = "local-memory.sqlite";
    const unlock = acquireWriter(p.dir);
    try {
      const backup = await ensureBackup(path.join(p.dir, database));
      fs.copyFileSync(backup, path.join(restored.dir, database), fs.constants.COPYFILE_EXCL);
    } finally { unlock(); }
    live = await start(restored);
    await verify(live.call, note, receipt.id, saved.id);
    return { firstRecallMs, coldMs, restartMs, hooks, oneNoteHttp: summary(reads),
      contention: { sessions: 10, owners: 1, handoff: true, requests: race.timing },
      recovery: { acknowledged: 2, afterKill: 2, afterRestore: 2, sameReceipt: true } };
  } finally {
    await live?.kill();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  }
}
