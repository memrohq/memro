import { test } from "node:test";
import assert from "node:assert/strict";
import { describe, parseAnswer, slugOf } from "../src/run.js";
import { parseArgs } from "../src/cli.js";

test("an answer allows on yes, denies on no, and passes anything else on as the user's instruction", () => {
  for (const t of ["y", "Yes", "ok", "approve", "go ahead", "yes!"]) assert.equal(parseAnswer(t).allow, true, t);
  for (const t of ["n", "No", "deny", "stop."]) assert.deepEqual(parseAnswer(t), { allow: false, message: "The user denied this." }, t);
  assert.deepEqual(parseAnswer("no, use pnpm instead"), { allow: false, message: "The user denied this and said: no, use pnpm instead" });
  assert.equal(parseAnswer("yes but only in src").allow, false, "a yes with conditions goes to the agent");
});

test("a task becomes a short worktree name", () => {
  assert.match(slugOf("Fix the login bug in auth.js, then add tests"), /^fix-the-login-bug-in-auth-js-the-[0-9a-f]{4}$/);
  assert.match(slugOf("!!!"), /^task-[0-9a-f]{4}$/);
});

test("a prompt is described in one line", () => {
  assert.equal(describe("Bash", { command: "npm   install\nleft-pad" }), "Bash npm install left-pad");
  assert.equal(describe("WebFetch", { url: "https://x.dev" }), "WebFetch https://x.dev");
  assert.equal(describe("Bash", { command: "x".repeat(300) }).length, 120);
});

test("run takes the agent, the task, --here and the agent's own flags after --", () => {
  const o = parseArgs(["run", "codex", "add", "tests", "--here", "--", "--model", "o3", "--here"]);
  assert.deepEqual([o.command, o.args, o.here, o.passthrough], ["run", ["codex", "add", "tests"], true, ["--model", "o3", "--here"]]);
  assert.throws(() => parseArgs(["agents", "--here"]), /Unexpected argument/);
});
