import { test } from "node:test";
import assert from "node:assert/strict";
import { detectWorkspace } from "../src/workspace.js";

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
