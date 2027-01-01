// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { execFile, execFileSync } from "../src/child.js";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { installHookFiles } from "../src/clients.js";
import { coordinatorFetch, checkReceipt } from "../src/coordinator-response.js";

const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
const unknown = { code: "outcome_unknown", error: "untrusted-detail" };
const refused = { code: "queue_full", accepted: false, error: "untrusted-detail" };

test("only explicit refusal is safe to repeat, and replies cannot inject retry IDs", async t => {
  const save_id = randomUUID(), fake = randomUUID();
  let data;
  t.mock.method(globalThis, "fetch", async () => Response.json(data, { status: 503 }));
  for (data of [unknown, { ...unknown, save_id: fake, accepted: false }, { code: "queue_full" }, null, refused]) {
    await assert.rejects(coordinatorFetch("http://unused", { method: "POST" }, "/memory", { save_id }), err => {
      assert.equal(err.code, data === refused ? "queue_full" : "outcome_unknown");
      assert.ok(!err.message.includes(fake));
      assert.equal(err.message.includes(save_id), data !== refused);
      return true;
    });
  }
  data = unknown;
  await assert.rejects(coordinatorFetch("http://unused", { method: "POST" }, "/search", {}), { code: "unavailable" });
  data = { code: "sqlite_required" };
  await assert.rejects(coordinatorFetch("http://unused", { method: "GET" }, "/search?q=1"), /node:sqlite/);
});

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro stalled client "));
  const dir = path.join(home, ".memro"), hooks = path.join(dir, "hooks");
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
  installHookFiles(hooks, { localMCP: true });
  const token = randomUUID(), requests = [];
  const resource = "shop/cart.js", session_id = "claude-code:abcdef12";
  const state = { home, probes: [], verifiedRoutes: [], reply: unknown, fail: "/memory", requests };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const send = (data, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json", ...(data === refused && { "Retry-After": "1" }) });
      res.end(JSON.stringify(data));
    };
    if (url.pathname === "/health") {
      const nonce = url.searchParams.get("nonce");
      state.probes.push({ nonce, auth: req.headers.authorization });
      return send({ save_ids: true, proof: createHmac("sha256", token).update(nonce || "").digest("hex") });
    }
    if (req.headers.authorization !== "Bearer " + token) return send({}, 401);
    state.verifiedRoutes.push(url.pathname);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw && JSON.parse(raw);
    if (url.pathname === "/coordination/active") return send({ claims: [{ resource, session_id, lease_id: "current" }], intents: [] });
    if (body?.resource?.startsWith("agents/")) return send({ granted: true });
    requests.push({ route: url.pathname, body });
    if (url.pathname === state.fail) {
      if (state.reply === "disconnect") return res.destroy();
      return send(state.reply, 503);
    }
    return send({ granted: true, released: true, results: [] });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  fs.writeFileSync(path.join(dir, "local.json"), JSON.stringify({ port: server.address().port, token, enabled: true }));
  fs.writeFileSync(path.join(dir, "credentials.json"), JSON.stringify({ mode: "local" }));
  const env = { HOME: home, USERPROFILE: home, MEMRO_HOME: home, MEMRO_KEYCHAIN: "off", PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot, MEMRO_DISABLE_AUTO_UPDATE: "1", MEMRO_DISABLE_CONFLICT_SCAN: "1" };
  state.run = (args, input) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, args, { cwd: home, env, timeout: 20000 }, (err, stdout, stderr) => {
      if (err?.killed || (err && typeof err.code !== "number")) return reject(err);
      resolve({ status: err?.code || 0, stdout, stderr });
    });
    child.stdin.end(input && JSON.stringify(input) + "\n");
  });
  state.hook = async event => {
    const r = await state.run([path.join(hooks, "memro-hook.mjs"), "claude-code"],
      { session_id: "abcdef123456", cwd: home, ...event });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout || "null");
  };
  state.mcp = async (name, args) => {
    const r = await state.run([path.join(hooks, "memro-mcp.mjs")],
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    assert.equal(r.status, 0, r.stderr);
    const { result } = JSON.parse(r.stdout);
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0].text, /untrusted-detail|private note/);
    return result.content[0].text;
  };
  return state;
}

test("offline CLI and installed MCP report uncertain saves once, without disclosing content", async t => {
  const f = await fixture(t);
  const save_id = randomUUID();
  for (const reply of [unknown, refused, "disconnect"]) {
    f.reply = reply;
    const before = f.requests.length;
    const result = await f.run([cli, "remember", "private note"]);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout + result.stderr, /Remembered|private note|untrusted-detail/);
    assert.match(result.stderr, reply === refused ? /not accepted/ : /confirm the save/);
    const text = await f.mcp("remember", { content: "private note", save_id });
    assert.match(text, reply === refused ? /not accepted/ : new RegExp(save_id));
    assert.equal(f.requests.length - before, 2);
    assert.equal(f.requests.at(-1).body.save_id, save_id);
  }
});

test("concurrent work shares one unauthenticated probe per installed hook process", async t => {
  const f = await fixture(t);
  for (let i = 1; i <= 2; i++) {
    f.verifiedRoutes.length = 0;
    await f.hook({ hook_event_name: "UserPromptSubmit", prompt: "What did we decide for the cart?" });
    assert.ok(f.verifiedRoutes.length >= 2, JSON.stringify(f.verifiedRoutes));
    assert.equal(f.probes.length, i);
    assert.equal(f.probes.at(-1).auth, undefined);
    assert.match(f.probes.at(-1).nonce, /^[0-9a-f]{32}$/);
  }
  assert.notEqual(f.probes[0].nonce, f.probes[1].nonce);
});

test("installed hook pauses the edit and never releases after an uncertain handoff", async t => {
  const f = await fixture(t);
  for (const reply of [unknown, refused, "disconnect"]) {
    f.reply = reply;
    f.fail = "/coordination/claim";
    f.requests.length = 0;
    const out = await f.hook({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "cart.js" } });
    assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny", JSON.stringify(out));
    assert.match(out.hookSpecificOutput.permissionDecisionReason, reply === refused ? /not accepted/ : /may have completed/);
    assert.equal(f.requests.filter(r => r.route === f.fail).length, 1);
    f.fail = "/coordination/handoff";
    f.requests.length = 0;
    const stop = await f.hook({ hook_event_name: "Stop", last_assistant_message: "Updated the cart." });
    assert.match(stop?.systemMessage || "", /unconfirmed/);
    assert.equal(f.requests.filter(r => r.route === f.fail).length, 1);
    assert.ok(!f.requests.some(r => r.route === "/coordination/release"));
  }
});

test("a pending local plan is never sent to a second target and a release stays unconfirmed", async t => {
  const f = await fixture(t);
  f.fail = "/coordination/claim";
  const dir = f.home;
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "test");
  fs.writeFileSync(path.join(dir, "cart.js"), "");
  const plan = await f.run([cli, "plan", "cart.js"]);
  assert.notEqual(plan.status, 0);
  assert.match(plan.stderr, /may have completed/);
  assert.equal(f.requests.filter(r => r.route === f.fail).length, 1);
  f.fail = "/coordination/release";
  const lease_id = randomUUID();
  const release = await f.mcp("release_task", { resource: "shop/cart.js", lease_id });
  assert.match(release, new RegExp(lease_id));
  assert.equal(f.requests.filter(r => r.route === f.fail).length, 1);
});

test("missing or malformed success receipts cannot authorize a write", () => {
  for (const [route, data] of [["/memory", { id: " " }], ["/coordination/claim", { granted: "yes" }],
    ["/coordination/handoff", {}], ["/coordination/release", { released: false }]]) {
    assert.throws(() => checkReceipt(route, {}, data), { code: "outcome_unknown" });
  }
  assert.equal(checkReceipt("/coordination/claim", {}, { granted: false }).granted, false);
});
