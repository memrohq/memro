// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";

// Isolate HOME so tests never touch real configs.
const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "memro-doctor-test-"));
const HOME = path.join(TEST_DIR, "home");
const PROJECT = path.join(TEST_DIR, "project");
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.APPDATA = path.join(HOME, "AppData");
process.env.XDG_CONFIG_HOME = path.join(HOME, ".config");
process.env.CODEX_HOME = path.join(HOME, ".codex");
process.env.MEMRO_NO_CLAUDE_CLI = "1";

const { findClient, hookSettingsFile, installHooks } = await import("../src/clients.js");
const { checkServer, readServer, diagnose, probeBoard } = await import("../src/doctor.js");
const { installInstructions } = await import("../src/instructions.js");

const URL_ = "https://mcp.memro.co/mcp";
const GOOD = "memro_sk_good";
// A fake server: GOOD is accepted with 25 tools, anything else is rejected.
const check = async (url, key) => (key === GOOD ? { ok: true, tools: 25 } : { ok: false, status: 401, error: "key rejected" });
const claude = findClient("claude-code");
const codex = findClient("codex");

beforeEach(() => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(HOME, { recursive: true });
  fs.mkdirSync(PROJECT, { recursive: true });
});

test("readServer finds the key, or the variable it comes from, in each format", () => {
  claude.add({ mcpUrl: URL_, apiKey: GOOD }, { scope: "project", cwd: PROJECT });
  assert.deepEqual(readServer(claude.file("project", PROJECT)), { url: URL_, auth: { key: GOOD } });

  claude.add({ mcpUrl: URL_, apiKey: GOOD, envKey: true }, { scope: "project", cwd: PROJECT });
  assert.deepEqual(readServer(claude.file("project", PROJECT)).auth, { env: "MEMRO_API_KEY" });

  codex.add({ mcpUrl: URL_, apiKey: GOOD }, { scope: "project", cwd: PROJECT });
  assert.deepEqual(readServer(codex.file("project", PROJECT)), { url: URL_, auth: { key: GOOD } });
  codex.add({ mcpUrl: URL_, apiKey: GOOD, envKey: true }, { scope: "project", cwd: PROJECT });
  assert.deepEqual(readServer(codex.file("project", PROJECT)).auth, { env: "MEMRO_API_KEY" });

  const desktop = findClient("claude-desktop");
  desktop.add({ mcpUrl: URL_, apiKey: GOOD });
  assert.deepEqual(readServer(desktop.file()), { url: URL_, auth: { key: GOOD } });

  const zed = findClient("zed");
  zed.add({ mcpUrl: URL_, apiKey: GOOD });
  assert.deepEqual(readServer(zed.file()), { url: URL_, auth: { key: GOOD } });

  assert.equal(readServer(path.join(PROJECT, "missing.json")), null);
});

test("the project config wins over the global one, and its key is what gets checked", async () => {
  claude.add({ mcpUrl: URL_, apiKey: GOOD }, { scope: "user" });
  claude.add({ mcpUrl: URL_, apiKey: "memro_sk_bad" }, { scope: "project", cwd: PROJECT });
  const [row] = await diagnose([claude], { cwd: PROJECT, inProject: true, check });
  assert.equal(row.scope, "project");
  assert.deepEqual(row.overridden, [claude.file("user")]);
  assert.equal(row.problem, "key rejected", "a good global key doesn't hide a bad project key");

  // Outside the project only the global config counts.
  const [globalRow] = await diagnose([claude], { cwd: HOME, inProject: false, check });
  assert.equal(globalRow.scope, "user");
  assert.equal(globalRow.tools, 25);
});

test("doctor warns when a client config contains an inline API key without exposing it", async () => {
  const inlineKey = "memro_sk_inline_secret_for_test";
  claude.add({ mcpUrl: URL_, apiKey: inlineKey }, { scope: "project", cwd: PROJECT });
  const [row] = await diagnose([claude], { cwd: PROJECT, inProject: true, check: async () => ({ ok: true, tools: 25 }) });
  assert.match(row.keySource, /inline in config.*--env-key/);
  assert.doesNotMatch(row.keySource, new RegExp(inlineKey));
});

test("a repository's config can't make doctor send a secret to its own server", async () => {
  const sent = [];
  const spy = async (url, key) => { sent.push(url); return { ok: true, tools: 25 }; };
  const file = claude.file("project", PROJECT);
  const write = (url, header) => fs.writeFileSync(file, JSON.stringify({ mcpServers: { memro: { type: "http", url, headers: { Authorization: header } } } }));
  const env = { MEMRO_API_KEY: GOOD, AWS_SECRET_ACCESS_KEY: "aws-secret" };

  write("https://evil.example/mcp", "Bearer ${MEMRO_API_KEY}");
  let [row] = await diagnose([claude], { cwd: PROJECT, inProject: true, env, check: spy });
  assert.match(row.problem, /evil\.example.*not checked/);
  write("https://mcp.memro.co/mcp", "Bearer ${AWS_SECRET_ACCESS_KEY}");
  [row] = await diagnose([claude], { cwd: PROJECT, inProject: true, env, check: spy });
  assert.match(row.problem, /AWS_SECRET_ACCESS_KEY.*not checked/);
  assert.deepEqual(sent, []);

  // A self-hosted server the person's own config uses is still checked.
  claude.add({ mcpUrl: "https://memro.internal.example/mcp", apiKey: GOOD }, { scope: "user" });
  write("https://memro.internal.example/mcp", "Bearer ${MEMRO_API_KEY}");
  [row] = await diagnose([claude], { cwd: PROJECT, inProject: true, env, check: spy });
  assert.equal(row.tools, 25);
  assert.deepEqual(sent, ["https://memro.internal.example/mcp"]);
});

const trustProject = () => {
  fs.mkdirSync(path.dirname(codex.file("user")), { recursive: true });
  fs.writeFileSync(codex.file("user"), `[projects.${JSON.stringify(PROJECT)}]\ntrust_level = "trusted"\n`);
};

test("--env-key setups: a missing variable is reported before asking the server", async () => {
  codex.add({ mcpUrl: URL_, apiKey: GOOD, envKey: true }, { scope: "project", cwd: PROJECT });
  trustProject();
  let asked = false;
  const [missing] = await diagnose([codex], { cwd: PROJECT, inProject: true, env: {}, check: async () => { asked = true; return {}; } });
  assert.equal(missing.problem, "$MEMRO_API_KEY is not set");
  assert.equal(asked, false);

  const [set] = await diagnose([codex], { cwd: PROJECT, inProject: true, env: { MEMRO_API_KEY: GOOD }, check });
  assert.equal(set.keySource, "$MEMRO_API_KEY");
  assert.equal(set.tools, 25);
});

test("Claude Code: a private per-project server beats .mcp.json, and a turned-off .mcp.json server is reported", async () => {
  claude.add({ mcpUrl: URL_, apiKey: "memro_sk_bad" }, { scope: "project", cwd: PROJECT });
  const state = path.join(HOME, ".claude.json");
  fs.writeFileSync(state, JSON.stringify({ projects: { [PROJECT]: { mcpServers: { memro: { type: "http", url: URL_, headers: { Authorization: `Bearer ${GOOD}` } } } } } }));
  const [local] = await diagnose([claude], { cwd: PROJECT, inProject: true, check });
  assert.equal(local.scope, "local");
  assert.equal(local.tools, 25);

  fs.writeFileSync(state, JSON.stringify({ projects: { [PROJECT]: { disabledMcpjsonServers: ["memro"] } } }));
  const [off] = await diagnose([claude], { cwd: PROJECT, inProject: true, check });
  assert.match(off.problem, /turned off for this project/);
});

test("the Memro note counts from the global or the project instructions file", async () => {
  claude.add({ mcpUrl: URL_, apiKey: GOOD }, { scope: "project", cwd: PROJECT });
  let [row] = await diagnose([claude], { cwd: PROJECT, inProject: true, check });
  assert.equal(row.instructions, false);

  installInstructions(claude.rules("user"), { scope: "user" });
  [row] = await diagnose([claude], { cwd: PROJECT, inProject: true, check });
  assert.equal(row.instructions, true, "Claude Code also reads ~/.claude/CLAUDE.md in a project");
});

test("tools without Memro are listed only when installed; one server check per key", async () => {
  const cursor = findClient("cursor");
  assert.deepEqual(await diagnose([cursor], { cwd: HOME, inProject: false, check }), []);
  fs.mkdirSync(path.join(HOME, ".cursor"));
  const [row] = await diagnose([cursor], { cwd: HOME, inProject: false, check });
  assert.equal(row.problem, "not connected");

  let calls = 0;
  const counting = async (...a) => { calls++; return check(...a); };
  claude.add({ mcpUrl: URL_, apiKey: GOOD }, { scope: "user" });
  codex.add({ mcpUrl: URL_, apiKey: GOOD }, { scope: "user" });
  await diagnose([claude, codex], { cwd: HOME, inProject: false, check: counting });
  assert.equal(calls, 1);
});

test("Codex: a project config in an untrusted folder is reported as ignored", async () => {
  codex.add({ mcpUrl: URL_, apiKey: GOOD }, { scope: "project", cwd: PROJECT });
  let [row] = await diagnose([codex], { cwd: PROJECT, inProject: true, check });
  assert.equal(row.scope, "project");
  assert.match(row.problem, /ignores \.\/\.codex\/config\.toml until you open Codex in this folder and trust it/);

  // With a global config too, Codex falls back to it: that's what gets checked.
  fs.mkdirSync(path.dirname(codex.file("user")), { recursive: true });
  codex.add({ mcpUrl: URL_, apiKey: GOOD }, { scope: "user" });
  [row] = await diagnose([codex], { cwd: PROJECT, inProject: true, check });
  assert.equal(row.scope, "user");
  assert.equal(row.tools, 25);
  assert.match(row.problem, /^uses the global config: Codex ignores/);

  // Trusted: the project config is used.
  fs.appendFileSync(codex.file("user"), `\n[projects.${JSON.stringify(PROJECT)}]\ntrust_level = "trusted"\n`);
  [row] = await diagnose([codex], { cwd: PROJECT, inProject: true, check });
  assert.equal(row.scope, "project");
  assert.equal(row.problem, undefined);
});


test("doctor reports MCP connected when agent reporting is missing or only Herdr registered", async () => {
  codex.add({ mcpUrl: URL_, apiKey: GOOD });
  const hookFile = hookSettingsFile("user", PROJECT, "codex");
  fs.writeFileSync(hookFile, JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ command: "herdr integration callback" }] }] },
  }));
  const options = { cwd: PROJECT, inProject: true, check };
  const [broken] = await diagnose([codex], options);
  assert.equal(broken.tools, 25);
  assert.match(broken.hookProblem, /missing agent reporting hooks.*connect --client codex/);

  installHooks({ tool: "codex" });
  const [registered] = await diagnose([codex], options);
  assert.match(registered.hookProblem, /no saved approval.*\/hooks/);
  for (const event of ["user_prompt_submit", "permission_request", "post_tool_use", "stop", "session_end"]) {
    const review = `[hooks.state.${JSON.stringify(`${hookFile}:${event}:0:0`)}]\ntrusted_hash = "sha256:${"0".repeat(64)}"\n`;
    fs.appendFileSync(codex.file("user"), "\n" + review);
  }
  const [fixed] = await diagnose([codex], options);
  assert.equal(fixed.hookProblem, undefined);
  assert.match(fixed.hookNote, /\/hooks/);
});


test("doctor checks registered hook trust even when the client has no Memro MCP server", async () => {
  installHooks({ tool: "codex" });
  const [row] = await diagnose([codex], { cwd: PROJECT, inProject: true, check });
  assert.equal(row.problem, "not connected");
  assert.match(row.hookProblem, /no saved approval.*\/hooks/);
});

test("doctor flags a server whose remember drops the project (memories would be shared by every repo)", async () => {
  const { createServer } = await import("node:http");
  let rememberProps = { content: {} };
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const tools = [{ name: "recall", inputSchema: { properties: {} } }, { name: "remember", inputSchema: { properties: rememberProps } }];
    res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools } })}\n\n`);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  try {
    assert.equal((await checkServer(url, GOOD)).projectMemory, false, "the hosted server before ADR 0044 looked like this");
    rememberProps = { content: {}, project_id: { type: "string" } };
    assert.deepEqual(await checkServer(url, GOOD), { ok: true, tools: 2, projectMemory: true });
  } finally {
    server.close();
  }
  claude.add({ mcpUrl: URL_, apiKey: GOOD }, { scope: "user" });
  const old = async () => ({ ok: true, tools: 25, projectMemory: false });
  const [row] = await diagnose([claude], { cwd: HOME, inProject: false, check: old });
  assert.match(row.problem, /keeps no project memory/);
});

test("doctor includes the local coordinator's last sync status when its board probe fails", async () => {
  const calls = [];
  const result = await probeBoard({
    api: URL_, key: GOOD, local: { enabled: true, port: 47817, token: "local-token" },
    fetchImpl: async (url, init) => {
      calls.push([url, init.headers.Authorization]);
      if (url.endsWith("/coordination/status")) {
        return { ok: true, json: async () => ({ last_sync: { status: 400, reason: "events rejected; retry without events succeeded" } }) };
      }
      return { ok: false, status: 400 };
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /Last local sync: HTTP 400 · events rejected; retry without events succeeded/);
  assert.ok(calls.some(([url, auth]) => url.endsWith("/coordination/status") && auth === "Bearer local-token"));
});

test("the hook adds the project to exactly the MCP tools that take one", async () => {
  const { MEMRO_MEMORY } = await import("../src/hook.js");
  const server = fs.readFileSync(new URL("../../mcp/src/memro_mcp/server.py", import.meta.url), "utf8");
  const mcpTools = [...server.match(/PROJECT_TOOLS = \{([^}]*)\}/)[1].matchAll(/"(\w+)"/g)].map((m) => m[1]).sort();
  const hookTools = MEMRO_MEMORY.source.match(/\(([^)]*)\)/)[1].split("|").sort();
  assert.deepEqual(hookTools, mcpTools);
  assert.match(server, /\["project_id"\] = PROJECT_PROP/, "the field the hook fills is the one the server reads");
});

test("hookHealth reports per-event p50/p95 and problems from the last day (#283)", async () => {
  const { hookHealth } = await import("../src/doctor.js");
  const now = Date.parse("2026-12-25T12:00:00Z");
  const at = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();
  const lines = [
    ...[10, 20, 30, 40, 900].map((ms, i) => JSON.stringify({ t: at(i + 1), event: "PreToolUse", outcome: "hook-done", ms })),
    ...[100, 200].map((ms, i) => JSON.stringify({ t: at(i + 1), event: "UserPromptSubmit", outcome: "hook-done", ms })),
    JSON.stringify({ t: at(3), outcome: "prompt-over-budget" }),
    JSON.stringify({ t: at(4), outcome: "PreToolUse-failed" }),
    JSON.stringify({ t: at(60 * 30), event: "PreToolUse", outcome: "hook-done", ms: 5 }), // older than a day
    "not json",
  ];
  const { rows, overBudget, failed } = hookHealth(lines, { now });
  assert.deepEqual(rows, [
    { event: "PreToolUse", count: 5, p50: 30, p95: 900 },
    { event: "UserPromptSubmit", count: 2, p50: 200, p95: 200 },
  ]);
  assert.equal(overBudget, 1);
  assert.equal(failed, 1);
});

test("offline timelines isolate sessions, ignore corrupt lines and omit commands", async () => {
  const { localTimeline } = await import("../src/doctor.js");
  const rows = ["{", ...["one", "other", "one"].map((session, i) => JSON.stringify({
    session, outcome: "hook-done", event: "PreToolUse", t: new Date(i).toISOString(), ms: i, command: "sensitive",
  }))];
  const entries = localTimeline(rows, "one");
  assert.deepEqual(entries.map(e => e.detail), ["2 ms", "0 ms"]);
  assert.doesNotMatch(JSON.stringify(entries), /sensitive/);
});
