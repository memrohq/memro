import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectWorkspace } from "../src/workspace.js";

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "memro-workspace-matrix-"));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
process.env.MEMRO_HOME = testHome;
delete process.env.MEMRO_SESSION_ID;
process.env.MEMRO_HOOKS_DIR = path.join(testHome, "hooks");
fs.mkdirSync(path.join(testHome, ".memro"), { recursive: true });
fs.writeFileSync(path.join(testHome, ".memro", "local.json"), JSON.stringify({ enabled: false, share_intents: true }));
const { handle, sessionOf } = await import("../src/hook.js");
const { send } = await import("../src/cli.js");

test("workspace conformance: detection, status, approval, wake and inbox delivery", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const cfg = { api: "https://matrix.test", apiKey: "test" };
  const cases = [
    ["herdr", { HERDR_ENV: "1", HERDR_PANE_ID: "wrong" }, "w1:p4", "prompt"],
    ["orca", { ORCA_TERMINAL_HANDLE: "term4" }, "term4", "send"],
    ["t3", { T3CODE_THREAD_ID: "thread4" }, "thread4", "send"],
    ["vscode", { TERM_PROGRAM: "vscode", VSCODE_TERM_ID: "term5" }, "term5"],
    ["terminal", { TERM_PROGRAM: "Apple_Terminal", TERM_SESSION_ID: "term6" }, "term6"],
    ["terminal", { TERM_PROGRAM: "iTerm.app", ITERM_SESSION_ID: "term7" }, "term7"],
    ["unknown", {}, null],
  ];
  for (const [i, [kind, env, id, action]] of cases.entries()) {
    const raw = `01a24732-f3cc-7442-9e6d-699c4e44c5c${i}`;
    const session = sessionOf({ session_id: raw }, "codex");
    const workspace = { kind, id, verified: !!action };
    const cwd = path.join(testHome, `case-${i}`);
    fs.mkdirSync(cwd);
    const wakes = [], intents = [], logs = [];
    let claim;
    const run = (bin, args) => {
      if (bin === "herdr" && args.at(-1) === "list") {
        return JSON.stringify({ result: { agents: [{ pane_id: id, agent_session: { value: raw } }] } });
      }
      wakes.push([bin, ...args]);
    };
    const detect = (name) => detectWorkspace(name, { ...env, ORCA_AGENT_SESSION_ID: raw, T3CODE_SESSION_ID: raw }, run);
    const event = (hook_event_name, extra) => handle({ session_id: raw, hook_event_name, cwd, ...extra }, cfg, "codex", detect);
    const message = (text) => send({ api: cfg.api, key: cfg.apiKey, from: "claude-code:sender", args: [session, text] },
      { run, has: (bin) => bin !== "orca.cmd", log: (line) => logs.push(line) });
    globalThis.fetch = async (url, init) => {
      const route = new URL(url).pathname;
      const body = init.body && JSON.parse(init.body);
      if (route === "/coordination/claim" && body.resource === `agents/${session}`) claim = { ...body, reason: body.intent };
      if (route === "/coordination/intent") intents.push({ ...body, id: String(intents.length) });
      return Response.json(route === "/coordination/active" ? { claims: claim ? [claim] : [], intents } : { granted: true });
    };
    assert.deepEqual(detect(session), workspace, kind);
    await event("SessionStart");
    assert.equal(claim.status.state, "idle", kind);
    assert.deepEqual(claim.status.workspace, workspace, kind);
    await message("first message");
    assert.equal(wakes.length, action ? 1 : 0, kind);
    if (action) {
      assert.ok(wakes[0].includes(action) && wakes[0].includes(id), kind);
      assert.match(logs[0], /woke it/);
    } else assert.ok(logs[0].includes(`Queued: will be delivered when ${session} next acts`), kind);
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
  assert.deepEqual(detectWorkspace("codex:deadbeef", env, run), { kind: "herdr", id: "w1:p1", verified: false });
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
