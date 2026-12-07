import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectWorkspace } from "../src/workspace.js";

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), "memro-workspace-matrix-"));
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
process.env.MEMRO_HOOKS_DIR = path.join(testHome, "hooks");
fs.mkdirSync(path.join(testHome, ".memro"), { recursive: true });
fs.writeFileSync(path.join(testHome, ".memro", "local.json"), JSON.stringify({ enabled: false, share_intents: true }));
const { handle } = await import("../src/hook.js");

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

test("adapter matrix keeps status, inbox and conflict handling consistent across Herdr, Orca, T3 and terminals", async () => {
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
    assert.ok(warned, `${name}: expected a conflict warning, calls=${routes.join(", ")}`);
    assert.match(warned.hookSpecificOutput.additionalContext, /expect a merge conflict/, `${name}: conflict warning is adapter independent`);
    assert.ok(routes.includes("/coordination/conflict-notice"), `${name}: conflict notice was posted (${routes.join(", ")}); result=${JSON.stringify(warned)}`);
    all.push(statusClaim.status.workspace.kind);
  }
  assert.deepEqual(all, ["terminal", "vscode", "orca", "t3", "herdr"]);
});
