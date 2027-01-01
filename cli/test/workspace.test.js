// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { tempDir } from "../test-support/temp.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "../src/child.js";
import { fileURLToPath } from "node:url";
import "../test-support/workspace-env.js";
import { detectWorkspace } from "../src/workspace.js";

const testHome = tempDir("memro-workspace-matrix-", { workerLifetime: true });
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
process.env.MEMRO_HOME = testHome;
delete process.env.MEMRO_SESSION_ID;
process.env.MEMRO_HOOKS_DIR = path.join(testHome, "hooks");
fs.mkdirSync(path.join(testHome, ".memro"), { recursive: true });
fs.writeFileSync(path.join(testHome, ".memro", "local.json"), JSON.stringify({ enabled: false, share_intents: true }));
// A detached scanner cannot use this file's mocked API and can recreate
// the fixture after teardown. Scanner behavior has its own tests.
process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
const { appOf, handle, sessionOf, whereOf } = await import("../src/hook.js");
const { send } = await import("../src/cli.js");

// Orca 1.4.287 supplies a terminal identity but no provider session id.
const orcaEnv = {
  ORCA_TERMINAL_HANDLE: "term_123", ORCA_PANE_KEY: "tab-1:leaf-1", ORCA_TAB_ID: "tab-1",
  ORCA_WORKSPACE_ID: "workspace-1", ORCA_WORKTREE_ID: "worktree-1", ORCA_AGENT_LAUNCH: "1",
  ORCA_AGENT_PANE: "1", TERM_PROGRAM: "Orca",
};
const orcaTerminal = (cwd) => ({
  handle: orcaEnv.ORCA_TERMINAL_HANDLE, worktreeId: orcaEnv.ORCA_WORKTREE_ID, worktreePath: cwd,
  tabId: orcaEnv.ORCA_TAB_ID, leafId: "leaf-1", connected: true, writable: true, orphaned: false, agentIdentity: "codex",
});

test("workspace conformance: detection, status, approval, wake and inbox delivery", async (t) => {
  assert.equal(detectWorkspace("codex:before-fixtures").kind, "unknown");
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const cfg = { api: "https://matrix.test", apiKey: "test" };
  const cases = [
    ["herdr", { HERDR_ENV: "1", HERDR_PANE_ID: "wrong" }, "w1:p4", "prompt", "PreToolUse"],
    ["orca", orcaEnv, "term_123", "send", "PostToolUse"],
    ["orca", { ...orcaEnv, ORCA_ENVIRONMENT: "build server" }, "term_123", "send", "PreToolUse", "build server"],
    ["orca", { ...orcaEnv, ORCA_HOST: "runtime:server-2" }, "term_123", "send", "PostToolUse", "server-2"],
    ["t3", { T3CODE_THREAD_ID: "thread4" }, "thread4", "send"],
    ["vscode", { TERM_PROGRAM: "vscode", VSCODE_TERM_ID: "term5" }, "term5"],
    ["terminal", { TERM_PROGRAM: "Apple_Terminal", TERM_SESSION_ID: "term6" }, "term6"],
    ["terminal", { TERM_PROGRAM: "iTerm.app", ITERM_SESSION_ID: "term7" }, "term7"],
    ["unknown", {}, null],
  ];
  for (const [i, [kind, env, id, action, firstTool, environment]] of cases.entries()) {
    const raw = `01a24732-f3cc-7442-9e6d-699c4e44c5c${i}`;
    const session = sessionOf({ session_id: raw }, "codex");
    const workspace = { kind, id, verified: !!action, ...(environment && { environment }) };
    const cwd = path.join(testHome, `case-${i}`);
    fs.mkdirSync(cwd);
    const wakes = [], intents = [], logs = [], lookups = [];
    let claim;
    const run = (bin, args, opts) => {
      if (bin === "herdr" && args.at(-1) === "list") {
        return JSON.stringify({ result: { agents: [{ pane_id: id, agent_session: { value: raw } }] } });
      }
      if (args.includes("show")) {
        lookups.push({ args, timeout: opts.timeout });
        return JSON.stringify({ ok: true, result: { terminal: orcaTerminal(cwd) } });
      }
      wakes.push([bin, ...args]);
    };
    const detect = (name, dir) => detectWorkspace(name, kind === "t3" ? { ...env, T3CODE_SESSION_ID: raw } : env, run, dir);
    const event = (hook_event_name, extra) => handle({ session_id: raw, hook_event_name, cwd, ...extra }, cfg, "codex", detect);
    const message = (text) => send({ api: cfg.api, key: cfg.apiKey, from: "claude-code:sender", args: [session, text] },
      { run, has: (bin) => bin !== "orca.cmd", log: (line) => logs.push(line) });
    globalThis.fetch = async (url, init) => {
      const route = new URL(url).pathname;
      const body = init.body && JSON.parse(init.body);
      if (route === "/coordination/claim" && body.resource === `agents/${session}`) {
        await new Promise((resolve) => setImmediate(resolve));
        claim = { ...body, reason: body.intent };
      }
      if (route === "/coordination/intent") intents.push({ ...body, id: String(intents.length) });
      return Response.json(route === "/coordination/active" ? { claims: claim ? [claim] : [], intents } : { granted: true });
    };
    assert.deepEqual(detect(session, cwd), workspace, kind);
    if (firstTool) {
      await event(firstTool, { tool_name: "Read", tool_input: { file_path: "README.md" } });
      assert.equal(claim?.status.state, "working", `${kind}: first ${firstTool} publishes before returning`);
      assert.deepEqual(claim.status.workspace, workspace, kind);
      await event("Stop");
    } else await event("SessionStart");
    assert.equal(claim.status.state, "idle", kind);
    assert.deepEqual(claim.status.workspace, workspace, kind);
    if (kind === "orca") {
      const route = environment ? ["--environment", environment] : [];
      assert.deepEqual(lookups[0].args, ["terminal", "show", "--terminal", id, "--json", ...route]);
      assert.ok(lookups[0].timeout > 0 && lookups[0].timeout <= 1000);
      assert.equal(appOf(claim.reason), `orca ${environment ? encodeURIComponent(environment) + " " : ""}${id}@${os.hostname()}`);
      assert.doesNotMatch(whereOf(claim.reason), /orca /);
      if (environment) claim.status.machine = "remote-machine";
    }
    await message("first message");
    assert.equal(wakes.length, action ? 1 : 0, kind);
    if (action) {
      assert.ok(wakes[0].includes(action) && wakes[0].includes(id), kind);
      if (environment) assert.deepEqual(wakes[0].slice(-2), ["--environment", environment]);
      assert.match(logs[0], /woke it/);
    } else assert.ok(logs[0].includes(`Queued: waiting for ${session} to check its inbox`), kind);
    const prompt = await event("UserPromptSubmit", { prompt: "continue" });
    assert.match(prompt.hookSpecificOutput.additionalContext, /first message/, kind);
    assert.equal(claim.status.state, "working", kind);
    const approval = { tool_name: "Bash", tool_input: { description: "Allow download? token=secret", command: "curl x" } };
    assert.equal(await event("PermissionRequest", approval), null, "approval is left to Codex");
    assert.equal(claim.status.state, "waiting_for_you", kind);
    assert.equal(claim.status.waiting_reason, "Allow download? token=[redacted]", kind);
    assert.deepEqual(claim.status.workspace, workspace, kind);
    await message("during approval");
    assert.match(logs.at(-1), /^Queued:/);
    assert.equal(wakes.length, action ? 1 : 0, "never type into an approval");
    const post = await event("PostToolUse", { tool_name: "mcp__example__read" });
    assert.match(post.hookSpecificOutput.additionalContext, /during approval/, kind);
    assert.equal(claim.status.state, "working", kind);
    assert.equal(claim.status.waiting_reason, null, kind);
    await message("next tool");
    const pre = await event("PreToolUse", { tool_name: "mcp__memro__claim_task", tool_input: { resource: "x" } });
    assert.match(pre.hookSpecificOutput.additionalContext, /next tool/, kind);
    assert.equal(pre.hookSpecificOutput.updatedInput.holder_session, session);
    await message("at stop");
    const stop = await event("Stop");
    assert.equal(stop.decision, "block", kind);
    assert.match(stop.reason, /at stop/);
    assert.doesNotMatch(stop.reason, /first message|during approval|next tool/);
    assert.equal(await event("Stop"), null, "messages delivered only once");
  }
});

test("an inherited Orca terminal cannot override the workspace matrix or T3 hook", () => {
  const env = { ...process.env, ...orcaEnv, ORCA_ENVIRONMENT: "inherited-server" };
  // Start a new test runner with its own test protocol and temporary home.
  delete env.NODE_TEST_CONTEXT;
  delete env.MEMRO_HOME;
  const child = spawnSync(process.execPath, ["--test", "--test-reporter=tap",
    "--test-name-pattern=^(workspace conformance:|inside T3 Code )",
    fileURLToPath(import.meta.url), fileURLToPath(new URL("hook.test.js", import.meta.url))],
    { env, encoding: "utf8", timeout: 60000 });
  assert.equal(child.status, 0, child.error?.message || child.stdout + child.stderr);
  assert.match(child.stdout, /# pass 2\b/);
});

test("Orca verifies one live agent in this checkout and caches only that destination", () => {
  const cwd = fs.mkdtempSync(path.join(testHome, "orca-checkout-"));
  const child = path.join(cwd, "src");
  fs.mkdirSync(child);
  const good = orcaTerminal(cwd);
  let count = 0;
  const run = () => { count++; return JSON.stringify({ ok: true, result: { terminal: good } }); };
  const detect = (env, runner = run, dir = child) => detectWorkspace("codex:cached01", env, runner, dir).verified;
  assert.equal(detect(orcaEnv), true);
  assert.equal(detect(orcaEnv), true);
  assert.equal(count, 1);
  assert.equal(detect({ ...orcaEnv, ORCA_TERMINAL_HANDLE: "term_other" }), false);
  assert.equal(detect({ ...orcaEnv, ORCA_ENVIRONMENT: "remote" }, () => { throw Error("offline"); }), false);
  assert.equal(detect(orcaEnv, run, testHome), false);
  for (const [index, override] of [
    { worktreeId: "another" }, { worktreePath: testHome + "-other" }, { tabId: "another" },
    { agentIdentity: "claude" }, { agentIdentity: undefined }, { connected: false }, { writable: false }, { orphaned: true },
  ].entries()) {
    const fake = () => JSON.stringify({ ok: true, result: { terminal: { ...good, ...override } } });
    assert.equal(detectWorkspace(`codex:negative${index}`, orcaEnv, fake, cwd).verified, false, JSON.stringify(override));
  }
  const ambiguous = () => JSON.stringify({ ok: true, result: { terminal: [good, good] } });
  assert.equal(detect(orcaEnv, ambiguous), false);
  const before = count;
  assert.equal(detect({ ...orcaEnv, ORCA_SESSION_ID: "cached01" }), true);
  assert.equal(detect({ ...orcaEnv, ORCA_AGENT_SESSION_ID: "different" }), false);
  assert.equal(detect({ ...orcaEnv, ORCA_PAIRING_CODE: "private" }), false);
  assert.equal(count, before, "legacy session ids remain authoritative");
});

test("workspace adapter matrix verifies herdr, Orca, and T3 and keeps plain terminals inbox-capable", () => {
  const session = "codex:abcdef12";
  const cases = [
    ["plain terminal", { TERM_PROGRAM: "WindowsTerminal", WT_SESSION: "terminal-1" }, { kind: "terminal", id: "terminal-1", verified: false }],
    ["VS Code terminal", { TERM_PROGRAM: "vscode", VSCODE_TERM_ID: "term-2" }, { kind: "vscode", id: "term-2", verified: false }],
    ["Orca", { ORCA_TERMINAL_HANDLE: "term-3", ORCA_AGENT_SESSION_ID: "abcdef12-1111" }, { kind: "orca", id: "term-3", verified: true }],
    ["T3 Code", { T3CODE_THREAD_ID: "thread-4", T3CODE_SESSION_ID: "abcdef12-2222" }, { kind: "t3", id: "thread-4", verified: true }],
    ["herdr", { HERDR_ENV: "1", HERDR_SESSION: "main", HERDR_PANE_ID: "w1:p1" }, { kind: "herdr", id: "w1:p3", verified: true }],
  ];
  for (const [name, env, expected] of cases) {
    const run = () => JSON.stringify({ result: { agents: [
      { pane_id: "w1:p1", agent_session: { value: "11111111-2222" } },
      { pane_id: "w1:p3", agent_session: { value: "abcdef12-3333" } },
    ] } });
    assert.deepEqual(detectWorkspace(session, env, run), expected, name);
  }
  assert.deepEqual(detectWorkspace(session, {}), { kind: "unknown", id: null, verified: false });
});

test("herdr pane ids inherited by children are not considered verified", () => {
  const env = { HERDR_ENV: "1", HERDR_SESSION: "main", HERDR_PANE_ID: "w1:p1" };
  const run = () => JSON.stringify({ result: { agents: [{ pane_id: "w1:p1", agent_session: { value: "different-session" } }] } });
  assert.deepEqual(detectWorkspace("codex:deadbeef", env, run), { kind: "herdr", id: null, verified: false });
});

test("adapter matrix keeps status, inbox and claims consistent across Herdr, Orca, T3 and terminals", async () => {
  const cases = [
    ["plain terminal", "plain123", { TERM_PROGRAM: "WindowsTerminal", WT_SESSION: "terminal-1" }, { kind: "terminal", id: "terminal-1", verified: false }],
    ["VS Code terminal", "vscode12", { TERM_PROGRAM: "vscode", VSCODE_TERM_ID: "term-2" }, { kind: "vscode", id: "term-2", verified: false }],
    ["Orca", "orca1234", { ORCA_TERMINAL_HANDLE: "term-3", ORCA_AGENT_SESSION_ID: "orca1234-1111" }, { kind: "orca", id: "term-3", verified: true }],
    ["T3 Code", "t3code12", { T3CODE_THREAD_ID: "thread-4", T3CODE_SESSION_ID: "t3code12-2222" }, { kind: "t3", id: "thread-4", verified: true }],
    ["Herdr", "herdr123", { HERDR_ENV: "1", HERDR_SESSION: "main", HERDR_PANE_ID: "w1:p1" }, { kind: "herdr", id: "w1:p4", verified: true }],
  ];
  const all = [];
  for (const [name, shortId, env, expected] of cases) {
    const session = `claude-code:${shortId}`;
    let activeReads = 0;
    const routes = [];
    const other = "codex:other1234";
    globalThis.fetch = async (url, init = {}) => {
      const route = url.slice("https://matrix.test".length);
      routes.push(route);
      const body = init.body ? JSON.parse(init.body) : null;
      let data = {};
      if (route === "/coordination/active") {
        activeReads++;
        data = activeReads === 1 ? { claims: [], intents: [{ id: "inbox-1", resource: `inbox/${session}`, session_id: "user", intent: "please check this" }] }
          : { claims: [{ resource: `agents/${other}`, session_id: other, reason: "working [memro-branch:other-branch]" }], intents: [] };
      } else if (route === "/coordination/claim" && body?.resource?.startsWith("agents/")) data = { granted: true };
      else if (route === "/coordination/claim") data = { granted: true, elsewhere: [{ resource: body.resource, holder_session: other, intent: "Edit editing a.js [C:/other@machine]" }] };
      else if (route === "/coordination/conflict-notice") data = { notified: true };
      else if (route === "/coordination/intent") data = { granted: true };
      return { ok: true, json: async () => data };
    };
    const run = () => JSON.stringify({ result: { agents: [{ pane_id: "w1:p4", agent_session: { value: `${shortId}-aaaa` } }] } });
    const workspaceFor = (id) => detectWorkspace(id, env, run);
    const cwd = path.join(testHome, name.replaceAll(" ", "-"));
    fs.mkdirSync(cwd, { recursive: true });
    const prompt = await handle({ hook_event_name: "UserPromptSubmit", session_id: shortId, cwd, prompt: "continue" },
      { api: "https://matrix.test", apiKey: "test" }, "claude-code", workspaceFor);
    const statusClaim = JSON.parse(await fs.promises.readFile(path.join(testHome, "hooks", `state-${session.replace(/[^\w-]/g, "_")}.json`), "utf8"));
    assert.deepEqual(statusClaim.status.workspace, expected, `${name}: status keeps its adapter workspace`);
    assert.match(prompt.hookSpecificOutput.additionalContext, /please check this/, `${name}: inbox appears at the next prompt`);
    const warned = await handle({ hook_event_name: "PreToolUse", session_id: shortId, cwd, tool_name: "Edit", tool_input: { file_path: path.join(cwd, "a.js") } },
      { api: "https://matrix.test", apiKey: "test" }, "claude-code", workspaceFor);
    // A claim held in another checkout is left to merge-tree prediction (conflicts.test.js covers each adapter there).
    assert.doesNotMatch(warned?.hookSpecificOutput?.additionalContext || "", /merge conflict/, `${name}: a claim elsewhere stays silent, calls=${routes.join(", ")}`);
    assert.ok(routes.includes("/coordination/claim"), `${name}: the edit was claimed (${routes.join(", ")})`);
    all.push(statusClaim.status.workspace.kind);
  }
  assert.deepEqual(all, ["terminal", "vscode", "orca", "t3", "herdr"]);
});

test("a stale Herdr or Orca environment cannot mask a verified native thread", () => {
  const env = { HERDR_ENV: "1", ORCA_TERMINAL_HANDLE: "other", ORCA_SESSION_ID: "other",
    T3CODE_THREAD_ID: "thread-A", T3CODE_SESSION_ID: "aaaaaaaa-1111" };
  const run = () => JSON.stringify({ agents: [] });
  assert.deepEqual(detectWorkspace("codex:aaaaaaaa", env, run),
    { kind: "t3", id: "thread-A", verified: true });
  assert.equal(detectWorkspace("codex:aaaaaaaa", { ...env, T3CODE_SESSION_ID: "", ORCA_SESSION_ID: "aaaaaaaa-1111" }, run).kind, "orca");
});

test("Windows shell wrappers resolve a unique Codex parent, with live revalidation", async () => {
  const { discoverHerdr, sameHerdrProcess } = await import("../src/workspace.js");
  const cwd = "C:/My work", session = "codex:session1";
  const agents = [111, 222].map(pid => ({ agent: "codex", pane_id: "p" + pid, terminal_id: "t" + pid,
    foreground_cwd: cwd, foreground_pid: pid }));
  let probes = 0;
  const discover = result => discoverHerdr(session, cwd, { parent: 333, platform: "win32", env: {},
    run: (bin, args, options) => {
      if (bin === "herdr") return JSON.stringify({ agents });
      probes++;
      assert.match(bin, /WindowsPowerShell.*powershell\.exe$/);
      assert.ok(options.timeout > 0 && options.timeout <= 1200);
      assert.match(args.at(-1), /\$n = 333/);
      if (result instanceof Error) throw result;
      return result;
    } }).workspace;
  const verified = discover("222\r\n");
  assert.equal(verified.id, "p222");
  assert.equal(probes, 1);
  assert.equal(sameHerdrProcess(agents, session, verified), agents[1]);
  for (const result of ["111\n222", "", "444", Error("timeout")]) assert.equal(discover(result).verified, false);
  agents[1].terminal_id = "replaced";
  assert.equal(sameHerdrProcess(agents, session, verified), null);
  agents[0].foreground_pid = 222;
  assert.equal(discover("222").verified, false);
});
