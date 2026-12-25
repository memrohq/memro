// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile, execFileSync } from "../src/child.js";
import { isolateGit } from "../test-support/git-env.js";
import { writeState } from "../src/status.js";
import { gitGuard } from "../src/git-guard.js";
import { MemroPlugin } from "../src/opencode-plugin.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro git guard "));
after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
isolateGit(home);
process.env.MEMRO_HOME = home;
process.env.MEMRO_DISABLE_CONFLICT_SCAN = "1";
fs.mkdirSync(path.join(home, ".memro"));
fs.writeFileSync(path.join(home, ".memro", "local.json"), '{"enabled":false}');
const { run: runHook } = await import("../src/hook.js");
// Adapter assertions cover event translation with real Git. Exercise the
// production guard cap separately with a controlled clock and Git responses.
const fixtureBudget = 10_000;
const run = (event, cfg, tool) => runHook(event, cfg, tool, undefined,
  (input, reply, opts) => gitGuard(input, reply, { ...opts, budgetMs: fixtureBudget }));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5000 }).trim();
const repo = path.join(home, "repo");
const other = path.join(home, "other checkout");
fs.mkdirSync(repo);
git(repo, "init", "-q", "-b", "main");
git(repo, "commit", "-qm", "initial", "--allow-empty");
git(repo, "worktree", "add", "-q", "-b", "topic", other);
const peer = (session, dir, branch, state = "working") => ({
  session_id: session, resource: "agents/" + session, status: { state, branch, checkout: dir + "@" + os.hostname() },
});
const bob = peer("codex:bob", other, "topic");
const text = (reply) => reply?.hookSpecificOutput?.additionalContext || "";
async function check(command, { session = "codex:alice", cwd = repo, claims = [bob], post, reply = null, active, publish, deadline, tool = "codex",
  budgetMs = fixtureBudget, runGit = execFile } = {}) {
  const input = { cwd, hook_event_name: post ? "PostToolUse" : "PreToolUse", ...post };
  return gitGuard(input, reply, { command, session, tool, deadline, publish, budgetMs, execFile: runGit, wipes: /^git (reset|checkout|restore|clean)\b/,
    gitDirectory: (part) => part.cwd, active: active || (async () => ({ claims })) });
}

// Make real reflog entries without stashing any work or mutating a user's repository.
function entry(message) {
  git(repo, "commit", "--allow-empty", "-qm", "snapshot");
  const oid = git(repo, "rev-parse", "HEAD");
  git(repo, "update-ref", "--create-reflog", "-m", "On main: " + message, "refs/stash", oid);
  return oid;
}

test("stash position changes retain hash and message ownership across linked worktrees", async () => {
  const push = 'git stash push -m "my local note"';
  await check(push);
  const oid = entry("my local note");
  await check(push, { post: { exit_code: 0 } });
  assert.equal(await check("git stash pop"), null);
  assert.equal(await check("git stash drop 'stash@{0}'"), null);
  const theirs = { session: "codex:bob", cwd: other };
  assert.match(text(await check("git stash pop", theirs)), /codex:alice.*stash apply/);
  await check('git stash push -m "another note"', { session: "codex:bob" });
  entry("another note");
  assert.equal(await check('git stash drop "stash@{1}"'), null);
  for (const cmd of ["git stash drop", "git stash pop 0", "git stash clear"]) {
    assert.match(text(await check(cmd)), /codex:bob.*stash apply/, cmd);
  }
  assert.equal(await check("git stash apply " + oid), null);
  const files = path.join(home, ".memro", "hooks", "git-guard");
  const data = fs.readdirSync(files).map((file) => fs.readFileSync(path.join(files, file), "utf8")).join("");
  assert.ok(data.includes(oid));
  assert.doesNotMatch(data, /my local note|another note/);
  entry("unrecorded");
  assert.match(text(await check("git stash drop")), /unknown session/);
});

test("force pushes use destination refs, live holds and confirmed successful pushes", async () => {
  for (const cmd of ["git push --force origin HEAD:topic", "git push -f origin topic", "git push origin +HEAD:refs/heads/topic"]) {
    assert.match(text(await check(cmd)), /codex:bob.*topic.*--force-with-lease/);
  }
  for (const cmd of ["git push --force-with-lease origin topic", "git push --dry-run -f origin topic",
    "git push --force origin topic:mine", "git push origin topic", "echo 'git push --force origin topic'"]) {
    assert.equal(await check(cmd), null, cmd);
  }
  assert.equal(await check("git push -f origin topic", { claims: [peer("codex:bob", other, "topic", "finished")] }), null);
  const push = "git push origin HEAD:published";
  const force = "git push -f origin published";
  await check(push, { session: "codex:bob", post: { exit_code: 1 } });
  assert.equal(await check(force), null);
  await check(push, { session: "codex:bob", post: { exit_code: 0 } });
  assert.match(text(await check(force, { claims: [] })), /codex:bob.*published/);
  assert.equal(await check(force, { session: "codex:bob" }), null);
});

test("a slow Git startup can spend the shared budget on a confirmed push without extra probes", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const probes = [];
  const runGit = (_git, args, { timeout }, done) => {
    probes.push([args[0], timeout]);
    now += 800;
    if (timeout < 800) return done({ killed: true });
    done(null, [path.join(repo, ".git"), repo, "main"].join("\n"));
  };
  const options = { runGit, budgetMs: null, active: () => new Promise(() => {}) };
  await check("git push origin HEAD:slow", { ...options, session: "codex:bob", post: { exit_code: 0 } });
  const warning = await check("git push --force origin slow", options);
  assert.match(text(warning), /codex:bob.*slow.*--force-with-lease/);
  assert.deepEqual(probes.map(([op]) => op), ["rev-parse", "rev-parse"]);
  assert.ok(probes.every(([, ms]) => ms > 800 && ms <= 1250));
});

test("a slow reflog gets the remaining budget after the checkout probe", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const timeouts = [];
  let pushed = false;
  const runGit = (_git, args, { timeout }, done) => {
    timeouts.push(timeout);
    const checkout = args[0] === "rev-parse";
    const elapsed = checkout ? 300 : 800;
    now += elapsed;
    if (timeout < elapsed) return done({ killed: true });
    const tip = pushed ? "refs/remotes/origin/delayed@{0}\tabcd\tupdate by push" : "";
    done(null, checkout ? [path.join(repo, ".git"), repo, "main"].join("\n") : tip);
  };
  const options = { runGit, budgetMs: null, claims: [] };
  await check("git push origin delayed", { ...options, session: "cursor:bob", tool: "cursor" });
  pushed = true;
  const result = await check("git push --force origin delayed", options);
  assert.match(text(result), /cursor:bob.*delayed/);
  assert.equal(timeouts.length, 4);
  assert.ok(timeouts[0] <= 1250);
  assert.equal(timeouts[3], timeouts[2] - 300);
});

test("an exhausted Git budget fails open and logs once without command details", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const reply = { permission: "ask" };
  const runGit = (_git, _args, _opts, done) => done({ killed: true });
  for (let i = 0; i < 2; i++) {
    assert.equal(await check("git push -f origin sensitive-target", { reply, runGit }), reply);
  }
  const log = fs.readFileSync(path.join(home, ".memro", "hooks", "log.jsonl"), "utf8");
  const failures = log.trim().split("\n").map((s) => JSON.parse(s))
    .filter((e) => e.operation === "git-guard" && e.detail === "deadline exceeded");
  assert.equal(failures.length, 1);
  assert.doesNotMatch(log, /sensitive-target/);
});

test("shared checkout warnings preserve existing permission gates and ignore other machines", async () => {
  const reply = { hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "existing guard", additionalContext: "existing note" } };
  for (const cmd of ["git reset --hard", "git checkout -- .", "git restore .", "git clean -fd"]) {
    assert.equal(await check(cmd), null, cmd);
    const result = await check(cmd, { cwd: other, reply });
    assert.equal(result.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(result.hookSpecificOutput.permissionDecisionReason, "existing guard");
    assert.match(text(result), /existing note\nMemro: codex:bob.*git status/);
  }
  const remote = { ...bob, status: { checkout: repo + "@another-host", branch: "topic", repo_id: "repo-two" } };
  assert.equal(await check("git reset --hard", { claims: [remote] }), null);
  assert.equal(await check("git push -f origin topic", { claims: [remote] }), null);
  for (const cmd of ["git reset HEAD", "git restore one.js", "git clean -nfd", "git checkout -b new"]) {
    assert.equal(await check(cmd, { cwd: other }), null, cmd);
  }
});

test("branch deletion, removal and stale worktree pruning name the affected peer", async () => {
  for (const cmd of ["git branch -D topic", "git branch --delete topic", "git push origin --delete topic", "git push origin :topic"]) {
    assert.match(text(await check(cmd)), /codex:bob.*branch --merged/);
  }
  assert.match(text(await check('git worktree remove --force "' + other + '"')), /codex:bob.*worktree list/);
  assert.equal(await check("git worktree prune"), null);
  const stale = path.join(home, "stale");
  git(repo, "worktree", "add", "-q", "-b", "stale", stale);
  fs.renameSync(stale, stale + "-moved");
  const claims = [peer("codex:owner", stale, "stale")];
  assert.match(text(await check("git worktree prune", { claims })), /codex:owner.*worktree list/);
  assert.equal(await check("git worktree prune --dry-run", { claims }), null);
});

test("prune finds a moved worktree claimed through a symlinked parent", async (t) => {
  const parent = path.join(home, "physical");
  const alias = path.join(home, "linked parent");
  fs.mkdirSync(parent);
  try {
    fs.symlinkSync(parent, alias, process.platform === "win32" ? "junction" : "dir");
  } catch (err) {
    if (["EPERM", "EACCES", "ENOSYS", "ENOTSUP"].includes(err.code)) return t.skip("directory links unavailable");
    throw err;
  }
  const group = path.join(parent, "group");
  const tree = path.join(group, "topic");
  fs.mkdirSync(group);
  git(repo, "worktree", "add", "-q", "-b", "linked-topic", tree);
  const claimed = path.join(alias, "group", "topic");
  const checkout = process.platform === "win32" ? claimed.toUpperCase().replaceAll("\\", "/") : claimed;
  const claims = [peer("codex:linked", checkout, "linked-topic")];
  fs.renameSync(group, group + "-moved");
  assert.match(text(await check("git worktree prune", { claims })), /codex:linked.*worktree list/);
  assert.match(text(await check("git branch -D linked-topic", { claims })), /codex:linked.*branch --merged/);
  const sibling = peer("codex:sibling", claimed + "-other", "linked-topic");
  assert.equal(await check("git worktree prune", { claims: [sibling] }), null);
});

test("ordinary shell activity avoids the board and lookup failures fail open", async () => {
  let calls = 0;
  const active = async () => { calls++; throw Error("offline"); };
  for (const cmd of ["git status", "git stash list", "git log", "echo git reset --hard"]) assert.equal(await check(cmd, { active }), null);
  assert.equal(calls, 0);
  assert.equal(await check("git reset --hard", { active }), null);
  assert.equal(calls, 1);
});

const cfg = { api: "https://example.invalid", apiKey: "fixture" };
for (const tool of ["claude-code", "codex", "gemini-cli", "cursor", "opencode", "antigravity"]) {
  test(tool + " warns on Bash and PowerShell Git operations via the installed event shape", async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ granted: true, claims: [bob], intents: [] })));
    for (const shell of ["Bash", "PowerShell"]) {
      const id = tool + shell;
      const command = shell === "Bash" ? "git branch -D topic" : '& git.exe -C "' + repo + '" branch --delete topic';
      const pre = { cwd: repo, session_id: id, hook_event_name: "PreToolUse", tool_name: shell,
        tool_input: shell === "PowerShell" ? { script: command } : { command } };
      const event = {
        "gemini-cli": { ...pre, hook_event_name: "BeforeTool", tool_name: "run_shell_command", tool_input: { command } },
        cursor: { cwd: repo, conversation_id: id, hook_event_name: "beforeShellExecution", command },
        opencode: { ...pre, ...MemroPlugin.toolEvent(shell.toLowerCase(), pre.tool_input) },
        antigravity: { cwd: repo, conversationId: id, hookEventName: "PreToolUse", toolCall: { name: shell, args: pre.tool_input } },
      }[tool] || pre;
      let result = await run(event, cfg, tool);
      assert.doesNotMatch(JSON.stringify(result), /"deny"/);
      if (tool === "opencode" || tool === "antigravity") {
        const prompt = tool === "antigravity"
          ? { cwd: repo, conversationId: id, hookEventName: "PreInvocation", lastUserInput: "Continue" }
          : { cwd: repo, session_id: id, hook_event_name: "UserPromptSubmit", prompt: "Continue" };
        result = await run(prompt, cfg, tool);
        assert.doesNotMatch(JSON.stringify(await run(prompt, cfg, tool)), /branch --merged/);
      }
      assert.match(JSON.stringify(result), /codex:bob.*branch --merged/, shell);
    }
  });
}

test("a pre-only push needs a changed remote-tracking reflog before it counts", async () => {
  const push = "git push origin preview";
  const attempt = { tool: "cursor", session: "cursor:owner" };
  await check(push, attempt);
  assert.equal(await check("git push -f origin preview"), null);
  await check(push, attempt);
  git(repo, "update-ref", "--create-reflog", "-m", "update by push", "refs/remotes/origin/preview", "HEAD");
  assert.match(text(await check("git push -f origin preview")), /cursor:owner.*--force-with-lease/);
});

test("one reflog query covers a multi-ref push, ignoring missing refs and a newer fetch", async () => {
  const probes = [];
  const runGit = (file, args, options, done) => {
    probes.push(args[0]);
    return execFile(file, args, options, done);
  };
  git(repo, "commit", "--allow-empty", "-qm", "new tip");
  const refs = "origin team/first team/second fetched missing";
  await check("git push " + refs, { runGit, tool: "cursor", session: "cursor:owner" });
  for (const name of ["team/first", "team/second", "fetched"]) {
    git(repo, "update-ref", "--create-reflog", "-m", "update by push", "refs/remotes/origin/" + name, "HEAD");
  }
  git(repo, "update-ref", "-m", "fetch origin", "refs/remotes/origin/fetched", "HEAD~1");
  const result = text(await check("git push -f " + refs, { runGit, claims: [] }));
  assert.match(result, /cursor:owner.*team\/first/);
  assert.match(result, /cursor:owner.*team\/second/);
  assert.doesNotMatch(result, /fetched|missing/);
  assert.deepEqual(probes, ["rev-parse", "log", "rev-parse", "log"]);
});

test("a reported push result settles every ref, while an unknown one waits for the reflog", async () => {
  const cases = [
    ["reported", { exit_code: 0, tool_response: "pushed" }, true],
    ["failed", { exit_code: 1, tool_response: "rejected" }, false],
    ["unknown", { result_unknown: true }, true],
  ];
  for (const [name, result, owned] of cases) {
    const refs = [name + "/one", name + "/two"];
    const push = { tool: "opencode", session: "opencode:owner" };
    await check("git push origin " + refs.join(" "), push);
    await check("git push origin " + refs.join(" "), { ...push, post: result });
    const force = () => check("git push -f origin " + refs.join(" "), { claims: [] });
    // Only a definite success counts before the reflog has moved.
    if (name === "reported") {
      for (const ref of refs) assert.match(text(await force()), new RegExp("opencode:owner.*" + ref));
      continue;
    }
    for (const ref of refs) git(repo, "update-ref", "--create-reflog", "-m", "update by push", "refs/remotes/origin/" + ref, "HEAD");
    const warning = text(await force());
    // After a known failure, a later push by someone else is not this session's.
    for (const ref of refs) assert.equal(new RegExp("opencode:owner.*" + ref).test(warning), owned, name + " " + ref);
  }
});

test("push evidence travels by opaque intent only for the same repository with sharing enabled", async () => {
  const source = "codex:publisher";
  const recipient = "codex:recipient";
  const messages = [];
  const push = "git push origin HEAD:team/review";
  const opts = { post: { exit_code: 0 }, session: source, publish: async (m) => messages.push(m) };
  writeState(source, { repo_id: "shared-repo", git_status_cwd: repo });
  await check(push, opts);
  assert.equal(messages.length, 1);
  assert.match(messages[0].resource, /^git-push\/[a-f0-9]+$/);
  assert.doesNotMatch(JSON.stringify(messages), /team\/review|shared-repo/);
  const otherRepo = path.join(home, "remote clone");
  git(repo, "clone", "--quiet", repo, otherRepo);
  const force = () => check("git push -f origin team/review", { session: recipient, cwd: otherRepo,
    active: async () => ({ intents: messages, claims: [] }) });
  writeState(recipient, { repo_id: "different", git_status_cwd: otherRepo });
  assert.equal(await force(), null);
  writeState(recipient, { repo_id: "shared-repo", git_status_cwd: otherRepo });
  assert.match(text(await force()), /codex:publisher.*--force-with-lease/);
  const prefs = path.join(home, ".memro", "local.json");
  const saved = fs.readFileSync(prefs);
  try {
    fs.writeFileSync(prefs, '{"enabled":false,"share_intents":false}');
    await check(push, opts);
    assert.equal(messages.length, 1);
  } finally { fs.writeFileSync(prefs, saved); }
});

test("cross-machine branch claims use repo identity and stalled boards respect the remaining deadline", async () => {
  const session = "codex:tester";
  writeState(session, { repo_id: "shared", git_status_cwd: repo });
  const claims = [peer("claude-code:mac", "/Users/test/repo", "topic")];
  claims[0].status.checkout = "/Users/test/repo@mac.local";
  claims[0].repo_id = "shared";
  assert.match(text(await check("git branch -D topic", { claims, session })), /claude-code:mac/);
  claims[0].repo_id = "other";
  assert.equal(await check("git branch -D topic", { claims, session }), null);
  const reply = { hookSpecificOutput: { permissionDecision: "ask" } };
  const start = Date.now();
  const result = await check("git branch -D topic", { reply, deadline: start + 500, active: () => new Promise(() => {}) });
  assert.equal(result, reply);
  assert.ok(Date.now() - start < 900);
});
