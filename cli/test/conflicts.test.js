import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createConflictScheduler, detectConflicts, gitTop, gitWriteTargets, onPrompt, onToolDone, onToolStart, ownedWorktreeWrite, parseDiffRanges, predictLocalPair, rangeOverlaps, rangesOverlap, shellCommand, statusAgent } from "../src/conflicts.js";
import { localFile } from "../src/local.js";
import { readState } from "../src/status.js";

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "memro-conflict-test-"));
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.test", ...args], { cwd, encoding: "utf8" }).trim();

function setup(name, { sameLine = true, multiFile = true, uncommittedSession = "" } = {}) {
  const repo = path.join(TEMP, name);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "https://example.test/org/repo.git");
  fs.writeFileSync(path.join(repo, "Dockerfile"), "FROM base\nRUN setup\nCMD start\n");
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "service.go"), "package main\n\nfunc Start() {\n  return\n}\n");
  fs.mkdirSync(path.join(repo, "sandbox"));
  fs.writeFileSync(path.join(repo, "sandbox", "docker.go"), "package sandbox\n\nfunc Create() string {\n  return \"base\"\n}\n");
  fs.mkdirSync(path.join(repo, "workspace-hostd"));
  fs.writeFileSync(path.join(repo, "workspace-hostd", "main.go"), "package main\n\nfunc main() {\n  println(\"base\")\n}\n");
  fs.mkdirSync(path.join(repo, "cmd", "memro-cloud"), { recursive: true });
  fs.writeFileSync(path.join(repo, "cmd", "memro-cloud", "main.go"), "package main\n\nfunc main() {\n  run(\"base\")\n}\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const worktrees = {};
  for (const [session, branch] of [["agent-a", "work/a"], ["agent-b", "work/b"]]) {
    const dir = path.join(TEMP, `${name}-${session}`);
    git(repo, "worktree", "add", "-q", "-b", branch, dir);
    worktrees[session] = { dir, branch };
  }
  fs.writeFileSync(path.join(worktrees["agent-a"].dir, "Dockerfile"), "FROM alpine-a\nRUN setup\nCMD start\n");
  fs.writeFileSync(path.join(worktrees["agent-b"].dir, "Dockerfile"), sameLine
    ? "FROM alpine-b\nRUN setup\nCMD start\n"
    : "FROM base\nRUN setup\nCMD serve\n");
  for (const session of multiFile ? ["agent-a", "agent-b"] : []) {
    const dir = worktrees[session].dir;
    const suffix = session === "agent-a" ? "a" : "b";
    fs.writeFileSync(path.join(dir, "sandbox", "docker.go"), `package sandbox\n\nfunc Create() string {\n  return \"${suffix}\"\n}\n`);
    fs.writeFileSync(path.join(dir, "workspace-hostd", "main.go"), `package main\n\nfunc main() {\n  println(\"${suffix}\")\n}\n`);
    fs.writeFileSync(path.join(dir, "cmd", "memro-cloud", "main.go"), `package main\n\nfunc main() {\n  run(\"${suffix}\")\n}\n`);
  }
  for (const session of ["agent-a", "agent-b"]) {
    const dir = worktrees[session].dir;
    if (session === uncommittedSession) continue;
    git(dir, "add", "Dockerfile");
    git(dir, "commit", "-qm", `${session} Dockerfile edit`);
  }
  return { repo, worktrees };
}

function claim(session, worktree, repoID = "repo-id") {
  const status = {
    branch: worktree.branch,
    checkout: `${worktree.dir.replace(/\\/g, "/")}@${os.hostname()}`,
    repo_id: repoID,
    changed_files: [{ path: "repo/Dockerfile", lines: ["1-1"] }],
  };
  return { resource: `agents/${session}`, session_id: session, repo_id: repoID, reason: JSON.stringify(status) };
}

test("line range overlap is precise and content-free", () => {
  assert.ok(rangesOverlap("5-7", "7-9"));
  assert.ok(!rangesOverlap("5-6", "7-9"));
  assert.deepEqual(rangeOverlaps(
    [{ path: "repo/a.js", lines: ["1-2", "7-7"] }],
    [{ path: "repo/a.js", lines: ["2-3", "9-10"] }, { path: "repo/b.js", lines: ["1-9"] }],
  ), [{ path: "repo/a.js", lines: ["2-3"] }]);
  const parsed = parseDiffRanges("diff --git a/src/a.js b/src/a.js\n@@ -2,0 +3,2 @@ function updateCart()\n");
  assert.deepEqual(parsed, [{ path: "src/a.js", lines: ["3-4"], functions: ["updateCart"] }]);
});

test("unavailable Git detection stays silent and logs a local diagnostic", () => {
  const hooks = path.join(TEMP, "detector-log");
  const previous = process.env.MEMRO_HOOKS_DIR;
  process.env.MEMRO_HOOKS_DIR = hooks;
  try {
    assert.equal(gitTop(path.join(TEMP, "not-a-repository")), "");
    const entry = JSON.parse(fs.readFileSync(path.join(hooks, "log.jsonl"), "utf8").trim().split("\n").at(-1));
    assert.deepEqual([entry.component, entry.outcome, entry.operation], ["conflict-prediction", "unavailable", "git-top"]);
    assert.doesNotMatch(JSON.stringify(entry), /file contents|secret/);
  } finally {
    if (previous === undefined) delete process.env.MEMRO_HOOKS_DIR;
    else process.env.MEMRO_HOOKS_DIR = previous;
  }
});

test("worktree ownership denies git writes by a different session and permits explicit approval", () => {
  const root = path.join(TEMP, "owned-worktree");
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "Dockerfile"), "FROM base\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const ownerDir = path.join(TEMP, "owned-worktree-agent");
  git(root, "worktree", "add", "-q", "-b", "owner", ownerDir);
  const claims = [claim("codex:owner", { branch: "owner", dir: ownerDir })];
  claims[0].reason = JSON.stringify({ branch: "owner", checkout: `${ownerDir.replace(/\\/g, "/")}@${os.hostname()}`, repo_id: "repo-id" });
  assert.deepEqual(gitWriteTargets("git add Dockerfile && git commit -m ok", ownerDir).map((x) => x.operation), ["add", "commit"]);
  assert.equal(gitWriteTargets("git status && git stash list", ownerDir).length, 0);
  const denied = ownedWorktreeWrite({ command: "git add Dockerfile", cwd: ownerDir, sessionId: "claude:other", claims });
  assert.equal(denied.owner, "codex:owner");
  assert.equal(denied.operation, "add");
  assert.equal(ownedWorktreeWrite({ command: "git -C \"" + ownerDir + "\" push origin owner", cwd: root, sessionId: "claude:other", claims }).owner, "codex:owner");
  for (const operation of ["add Dockerfile", "commit -m x", "reset --hard", "stash push", "checkout main", "restore Dockerfile", "rebase main", "merge main", "push origin owner"]) {
    assert.equal(ownedWorktreeWrite({ command: `git ${operation}`, cwd: ownerDir, sessionId: "claude:other", claims }).owner, "codex:owner", operation);
  }
  assert.equal(ownedWorktreeWrite({ command: "git reset --hard", cwd: ownerDir, sessionId: "codex:owner", claims }), null);
  assert.equal(ownedWorktreeWrite({ command: "git restore Dockerfile", cwd: ownerDir, sessionId: "claude:other", claims, approved: true }), null);
});

test("two worktrees with a real merge-tree conflict are detected and both sessions are told", async () => {
  const { repo, worktrees } = setup("real-conflict", { uncommittedSession: "agent-b" });
  const base = git(repo, "rev-parse", "main");
  assert.equal(git(worktrees["agent-b"].dir, "rev-parse", "HEAD"), base, "second agent has not committed its conflicting edits");
  assert.notEqual(git(worktrees["agent-b"].dir, "status", "--porcelain"), "", "second agent's edits are live in the worktree");
  const claims = [claim("agent-a", worktrees["agent-a"]), claim("agent-b", worktrees["agent-b"])];
  const pairFiles = await predictLocalPair({ cwd: worktrees["agent-b"].dir, first: statusAgent(claims[1]),
    second: statusAgent(claims[0]), repo: "repo", deadline: Date.now() + 10_000 });
  assert.ok(pairFiles?.length, "the real merge-tree detects the uncommitted conflict before agent B commits");
  for (const kind of ["plain_terminal", "orca", "t3", "herdr"]) {
    for (const item of claims) item.status = { ...JSON.parse(item.reason), workspace: { kind } };
    const saved = new Map();
    const notices = [];
    const selfNotices = [];
    const result = await detectConflicts({
      cwd: worktrees["agent-a"].dir,
      sessionId: "agent-b",
      claims,
      budgetMs: 1500,
      predictPair: async () => pairFiles,
      now: Date.UTC(2026, 11, 7),
      setConflicts(session, conflicts) { saved.set(session, conflicts); },
      async notify(message) { notices.push(message); return true; },
      async notifySelf(message) { selfNotices.push(message); return true; },
    });
    assert.equal(result.conflicts.length, 1, `${kind}: real merge conflict predicted`);
    assert.equal(result.conflicts[0].with, "agent-a");
    assert.equal(result.conflicts[0].with_branch, "work/a");
    assert.deepEqual(result.conflicts[0].files.sort((a, b) => a.path.localeCompare(b.path)), [
      { path: "repo/Dockerfile", lines: "1-1" },
      { path: "repo/cmd/memro-cloud/main.go", lines: "4-4" },
      { path: "repo/sandbox/docker.go", lines: "4-4" },
      { path: "repo/workspace-hostd/main.go", lines: "4-4" },
    ].sort((a, b) => a.path.localeCompare(b.path)));
    assert.match(result.message, /real merge conflict with agent-a/);
    assert.match(result.message, /another task first/);
    assert.match(result.message, /Create/);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].other, "agent-a");
    assert.match(notices[0].message, /rebase onto it and rerun your tests/);
    assert.equal(selfNotices.length, 1, `${kind}: the editing agent receives actionable inbox guidance`);
    assert.match(selfNotices[0].message, /another task first/);
    assert.match(notices[0].message, /sandbox\/docker.go/);
    assert.doesNotMatch(notices[0].message, /Create/);
    assert.equal(saved.get("agent-b")[0].with, "agent-a");
    assert.equal(saved.get("agent-a")[0].with, "agent-b");
    assert.equal(git(worktrees["agent-b"].dir, "rev-parse", "HEAD"), base, `${kind}: detection precedes agent B's commit`);
  }
  assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main", "prediction leaves the target checkout untouched");
});

test("cloud-only mode predicts conflicts at the next prompt, updates both inboxes and status", async () => {
  const { worktrees } = setup("cloud-prompt-conflict", { uncommittedSession: "agent-b" });
  const oldHome = process.env.MEMRO_HOME;
  const home = path.join(TEMP, "cloud-prompt-state");
  process.env.MEMRO_HOME = home;
  fs.mkdirSync(path.dirname(localFile()), { recursive: true });
  fs.writeFileSync(localFile(), JSON.stringify({ enabled: false }));
  const claims = [claim("agent-a", worktrees["agent-a"]), claim("agent-b", worktrees["agent-b"])];
  claims[0].status = { ...JSON.parse(claims[0].reason), checkout: "/remote/repo@remote-host" };
  const calls = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const route = new URL(url).pathname;
    calls.push({ route, body: init.body ? JSON.parse(init.body) : null });
    return {
      ok: true,
      json: async () => route === "/coordination/active" ? { claims } : { notified: true },
    };
  };
  let statusUpdates = 0;
  try {
    const out = await onPrompt({
      hook_event_name: "UserPromptSubmit",
      prompt: "Edit Dockerfile",
      cwd: worktrees["agent-b"].dir,
    }, null, {
      cfg: { api: "https://api.test", apiKey: "test-key" },
      session: "agent-b",
      publishStatus: async () => { statusUpdates += 1; },
    });
    assert.match(out.hookSpecificOutput.additionalContext, /real merge conflict with agent-a/);
    assert.equal(calls.filter((call) => call.route === "/coordination/conflict-notice").length, 1);
    assert.equal(calls.filter((call) => call.route === "/coordination/intent").length, 1);
    const peerNotice = calls.find((call) => call.route === "/coordination/conflict-notice");
    assert.equal(peerNotice.body.other_session, "agent-a", "the cloud delivers the pair to the remote agent's inbox");
    assert.match(peerNotice.body.message, /Dockerfile/);
    assert.equal(statusUpdates, 1);
    assert.equal(readState("agent-b").conflicts[0].with, "agent-a");
  } finally {
    globalThis.fetch = oldFetch;
    if (oldHome === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = oldHome;
  }
});

test("cloud-only long turns detect after an edit and deliver the peer inbox on its next tool call", async () => {
  const { worktrees } = setup("cloud-long-turn", { uncommittedSession: "agent-b", multiFile: false });
  const oldHome = process.env.MEMRO_HOME;
  const home = path.join(TEMP, "cloud-long-turn-state");
  process.env.MEMRO_HOME = home;
  fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
  fs.writeFileSync(localFile(), JSON.stringify({ enabled: false }));
  const claims = [claim("agent-a", worktrees["agent-a"]), claim("agent-b", worktrees["agent-b"])];
  claims[0].status = { ...JSON.parse(claims[0].reason), checkout: "/remote/repo@remote-host" };
  const calls = [];
  const intents = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const route = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ route, body });
    if (route === "/coordination/conflict-notice") {
      for (const recipient of [body.session_id, body.other_session]) {
        const sender = recipient === body.session_id ? body.other_session : body.session_id;
        intents.push({ id: `notice-${recipient}`, resource: `inbox/${recipient}`, session_id: sender,
          intent: body.message });
      }
    }
    return { ok: true, json: async () => route === "/coordination/active" ? { claims, intents } : { notified: true } };
  };
  let statusUpdates = 0;
  try {
    const post = await onToolDone({ hook_event_name: "PostToolUse", tool_name: "Edit", cwd: worktrees["agent-b"].dir }, null, {
      cfg: { api: "https://api.test", apiKey: "test-key" }, session: "agent-b", publishStatus: async () => { statusUpdates++; },
    });
    assert.match(post.hookSpecificOutput.additionalContext, /real merge conflict with agent-a/);
    assert.ok(statusUpdates > 0, "the detecting agent refreshes its board status");
    const detectedAt = readState("agent-b").conflict_tool_scan_at;
    const beforeThrottledCall = calls.length;
    await onToolDone({ hook_event_name: "PostToolUse", tool_name: "Bash", cwd: worktrees["agent-b"].dir }, null, {
      cfg: { api: "https://api.test", apiKey: "test-key" }, session: "agent-b",
    });
    assert.equal(calls.length, beforeThrottledCall, "a second tool event is suppressed for 60 seconds");
    assert.equal(readState("agent-b").conflict_tool_scan_at, detectedAt);

    const peer = await onToolStart({ hook_event_name: "PreToolUse", tool_name: "Edit", cwd: worktrees["agent-a"].dir }, {
      cfg: { api: "https://api.test", apiKey: "test-key" }, session: "agent-a", tool: "codex",
    });
    assert.match(peer.context, /inbox\/agent-a/);
    assert.match(peer.context, /from agent-b: Memro predicts a real merge conflict/);
    assert.equal(calls.filter((call) => call.route === "/coordination/active").length, 2,
      "no new prompt was needed; the next tool hook reads the inbox");
  } finally {
    globalThis.fetch = oldFetch;
    if (oldHome === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = oldHome;
  }
});

test("same-file edits with clean merge-tree results are silent", async () => {
  const { worktrees } = setup("clean-overlap", { sameLine: false, multiFile: false });
  const claims = [claim("agent-a", worktrees["agent-a"]), claim("agent-b", worktrees["agent-b"])];
  const notices = [];
  const saved = new Map();
  const result = await detectConflicts({
    cwd: worktrees["agent-a"].dir,
    sessionId: "agent-a",
    claims,
    setConflicts(session, conflicts) { saved.set(session, conflicts); },
    async notify(message) { notices.push(message); },
  });
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.message, "");
  assert.equal(notices.length, 0);
  assert.deepEqual(saved.get("agent-a"), []);
  assert.deepEqual(saved.get("agent-b"), []);
});

test("the scan budget keeps found conflicts and logs live agents skipped after the budget", async () => {
  const { worktrees } = setup("scan-budget", { multiFile: false });
  const logDir = path.join(TEMP, "scan-budget-log");
  const previousLogDir = process.env.MEMRO_HOOKS_DIR;
  process.env.MEMRO_HOOKS_DIR = logDir;
  const claims = [claim("agent-a", worktrees["agent-a"]), claim("agent-b", worktrees["agent-b"])];
  claims.push({ resource: "agents/codex:remote", session_id: "codex:remote", repo_id: "repo-id",
    reason: JSON.stringify({ branch: "work/remote", checkout: "/remote/repo@other-host", repo_id: "repo-id",
      changed_files: [{ path: "repo/Dockerfile", lines: ["1-1"] }] }) });
  const saved = new Map();
  const notices = [];
  let fakeTime = 0;
  let pairCalls = 0;
  try {
    const result = await detectConflicts({
      cwd: worktrees["agent-a"].dir,
      sessionId: "agent-a",
      claims,
      budgetMs: 1500,
      clock: () => fakeTime,
      predictPair() {
        pairCalls++;
        fakeTime = 1500;
        return [{ path: "repo/Dockerfile", lines: ["1-1"], functions: [] }];
      },
      setConflicts(session, conflicts) { saved.set(session, conflicts); },
      async notify(message) { notices.push(message); return true; },
      async notifySelf() { return true; },
    });
    assert.equal(pairCalls, 1, "later agents are not inspected after the budget expires");
    assert.equal(result.conflicts[0].with, "agent-b");
    assert.equal(saved.get("agent-a")[0].with, "agent-b", "the result found before the cutoff is retained");
    assert.equal(notices.length, 1, "the already-found pair is still notified");
    const log = fs.readFileSync(path.join(logDir, "log.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.ok(log.some((entry) => entry.operation === "scan-budget" && /skipped 1 remaining live agents/.test(entry.detail)));
    assert.ok(log.some((entry) => entry.operation === "scan-budget" && /started conflict inbox delivery/.test(entry.detail)));
  } finally {
    if (previousLogDir === undefined) delete process.env.MEMRO_HOOKS_DIR;
    else process.env.MEMRO_HOOKS_DIR = previousLogDir;
  }
});

test("remote worktrees use changed line ranges only", async () => {
  const { repo, worktrees } = setup("remote-ranges");
  const local = claim("agent-a", worktrees["agent-a"]);
  const remote = claim("codex:remote", { branch: "remote/feature", dir: "", path: "" });
  remote.reason = JSON.stringify({ branch: "remote/feature", checkout: "/other/repo@other-host", repo_id: "repo-id",
    changed_files: [{ path: "repo/Dockerfile", lines: ["1-1"] }] });
  const saved = [];
  const notices = [];
  const result = await detectConflicts({
    cwd: worktrees["agent-a"].dir,
    sessionId: "agent-a",
    claims: [local, remote],
    setConflicts(_session, conflicts) { saved.push(...conflicts); },
    async notify(message) { notices.push(message); },
  });
  assert.equal(result.conflicts[0].with, "codex:remote");
  assert.equal(notices.length, 1);
  assert.equal(saved[0].files[0].path, "repo/Dockerfile");
  assert.doesNotMatch(JSON.stringify(saved), /FROM alpine|CMD serve/);
  assert.ok(fs.existsSync(repo));
});

test("conflict scheduler debounces edits and scans periodically", async () => {
  const calls = [];
  let next = 0;
  const timeouts = new Map();
  const intervals = new Map();
  const timers = {
    setTimeout(fn, ms) { const id = ++next; timeouts.set(id, { fn, ms }); return { id, unref() {} }; },
    clearTimeout(timer) { timeouts.delete(timer?.id); },
    setInterval(fn, ms) { const id = ++next; intervals.set(id, { fn, ms }); return { id, unref() {} }; },
    clearInterval(timer) { intervals.delete(timer?.id); },
  };
  const scheduler = createConflictScheduler((x) => calls.push(x), { debounceMs: 100, everyMs: 5000, timers });
  scheduler.changed("first");
  scheduler.changed("second");
  assert.equal(timeouts.size, 1);
  [...timeouts.values()][0].fn();
  await Promise.resolve();
  assert.deepEqual(calls, ["second"]);
  [...intervals.values()][0].fn();
  await Promise.resolve();
  assert.deepEqual(calls, ["second", "second"], "the interval repeats the latest repo scan");
  scheduler.stop();
  assert.equal(intervals.size, 0);
});
