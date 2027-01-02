// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "../src/child.js";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";

import { allowWorktree, allowedWorktrees, changedPathsDisjoint, staleBaseNotice, createConflictScheduler, detectConflicts, gitTop, gitWriteTargets, onPrompt, onToolDone, onToolStart, ownedWorktreeWrite, parseDiffRanges, predictLocalPair, probeClosedTerminal, rangeOverlaps, rangesOverlap, shellCommand, startCloudConflictScan, startConflictMonitor, statusAgent } from "../src/conflicts.js";
import { localFile } from "../src/local.js";
import { decodePlan, planRepoKey } from "../src/plan.js";
import { changedRanges, changedRangesAsync, changedSnapshotAsync, readState, setConflicts, writeState } from "../src/status.js";

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), "memro-conflict-test-"));
const SCAN_TEST_BUDGET_MS = 120_000;
after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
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

function claim(session, worktree, repoID = "repo-id", changedPath = "Dockerfile") {
  const status = {
    branch: worktree.branch,
    checkout: `${worktree.dir.replace(/\\/g, "/")}@${os.hostname()}`,
    repo_id: repoID,
    changed_files: [{ path: `repo/${changedPath}`, lines: ["1-1"] }],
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
  // A session that ended keeps its finished status lease for a while; it owns nothing.
  for (const state of ["finished", "stopped", "crashed"]) {
    const ended = [{ ...claims[0], status: { ...JSON.parse(claims[0].reason), state } }];
    assert.equal(ownedWorktreeWrite({ command: "git commit -m x", cwd: ownerDir, sessionId: "claude:other", claims: ended }), null, state);
    // ...even next to an older synced copy of the same session that still says idle.
    const copy = (s, at) => ({ ...claims[0], heartbeat_at: at, status: { ...JSON.parse(claims[0].reason), state: s } });
    const stale = [copy("idle", "2026-12-12T08:00:00Z"), copy(state, "2026-12-12T08:05:00Z")];
    assert.equal(ownedWorktreeWrite({ command: "git commit -m x", cwd: ownerDir, sessionId: "claude:other", claims: stale }), null, `${state} + idle copy`);
    // A session resumed after it ended owns its worktree again, though an older copy still says ended.
    const resumed = [copy(state, "2026-12-12T08:05:00Z"), copy("working", "2026-12-12T08:09:00Z")];
    assert.equal(ownedWorktreeWrite({ command: "git commit -m x", cwd: ownerDir, sessionId: "claude:other", claims: resumed })?.owner, "codex:owner", `resumed after ${state}`);
  }
});

test("a checkout move stops a stale presence blocking git but preserves live owners", () => {
  const session = "claude-code:reviewer";
  const a = path.join(TEMP, "checkout-a"), b = path.join(TEMP, "checkout-b");
  for (const dir of [a,b]) git(TEMP, "init", "-q", "-b", "main", dir);
  const row = (dir, at) => ({resource:"agents/"+session, session_id:session,
    status:{state:"working", checkout:dir+"@"+os.hostname(), event_at_ms:at}, heartbeat_at:new Date(at).toISOString()});
  const lease = {lease_id:"current", expires_at:new Date(Date.now()+60000).toISOString()};
  const write = (cwd, claims) => ownedWorktreeWrite({command:"git add file", cwd, sessionId:"codex:writer", claims});
  const here = {...row(a,300), ...lease};
  const visit = {...row(b,200), heartbeat_at:new Date(400).toISOString()}; // re-synced after the move
  assert.equal(ownedWorktreeWrite({command:"git status", cwd:b, sessionId:session, claims:[here]}),null);
  for (const claims of [[visit,here],[here,visit]]) {
    assert.equal(write(b,claims),null);
    assert.equal(write(a,claims)?.owner,session);
  }
  const legacy = dir => ({...claim(session, {dir,branch:"main"}), heartbeat_at:new Date(dir===a ? 300 : 200).toISOString()});
  assert.equal(write(b, [legacy(b), legacy(a)]), null, "legacy reports use their heartbeat");
  const peer = claim("codex:owner", {dir:b, branch:"main"});
  assert.equal(write(b, [visit, here, peer])?.owner, "codex:owner", "a different agent still owns B");
  assert.equal(write(b,[row(a,100),visit])?.owner,session, "newest presence still owns B");
  assert.equal(write(b,[visit,row(a,300)]),null, "a second presence can supersede the first");
  assert.equal(write(b,[{...visit,...lease},row(a,300)])?.owner,session, "a live lease still protects B");
  assert.equal(write(b,[{...visit,...lease,expires_at:new Date(0).toISOString()}]),null);
  assert.equal(write(b,[{...visit,released_at:new Date(450).toISOString()}]),null);
  assert.equal(write(b,[{...visit,status:{...visit.status,state:"finished"}},here]),null);
});

test("two worktrees with a real merge-tree conflict are detected and both sessions are told", async () => {
  const { repo, worktrees } = setup("real-conflict", { uncommittedSession: "agent-b" });
  const base = git(repo, "rev-parse", "main");
  assert.equal(git(worktrees["agent-b"].dir, "rev-parse", "HEAD"), base, "second agent has not committed its conflicting edits");
  assert.notEqual(git(worktrees["agent-b"].dir, "status", "--porcelain"), "", "second agent's edits are live in the worktree");
  const claims = [claim("agent-a", worktrees["agent-a"]), claim("agent-b", worktrees["agent-b"])];
  const pairFiles = await predictLocalPair({ cwd: worktrees["agent-b"].dir, first: statusAgent(claims[1]),
    second: statusAgent(claims[0]), repo: "repo", deadline: Date.now() + SCAN_TEST_BUDGET_MS });
  assert.ok(pairFiles?.length, "the real merge-tree detects the uncommitted conflict before agent B commits");
  for (const kind of ["plain_terminal", "orca", "t3", "herdr"]) {
    for (const item of claims) item.status = { ...JSON.parse(item.reason), workspace: { kind } };
    const saved = new Map();
    const notices = [];
    const result = await detectConflicts({
      cwd: worktrees["agent-a"].dir,
      sessionId: "agent-b",
      claims,
      budgetMs: SCAN_TEST_BUDGET_MS,
      predictPair: async () => pairFiles,
      now: Date.UTC(2026, 11, 7),
      setConflicts(session, conflicts) { saved.set(session, conflicts); },
      async notify(message) { notices.push(message); return true; },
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
    assert.doesNotMatch(notices[0].message, /agent-[ab]/, "the server copies the same text to both inboxes");
    assert.match(notices[0].message, /sandbox\/docker.go/);
    assert.doesNotMatch(notices[0].message, /Create/);
    assert.equal(saved.get("agent-b")[0].with, "agent-a");
    assert.equal(saved.get("agent-a")[0].with, "agent-b");
    assert.equal(git(worktrees["agent-b"].dir, "rev-parse", "HEAD"), base, `${kind}: detection precedes agent B's commit`);
  }
  assert.equal(git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main", "prediction leaves the target checkout untouched");
});

test("cloud-only prompt returns cached conflicts and schedules detection without waiting", async () => {
  const { worktrees } = setup("cloud-prompt-conflict", { uncommittedSession: "agent-b" });
  const oldHome = process.env.MEMRO_HOME;
  const home = path.join(TEMP, "cloud-prompt-state");
  process.env.MEMRO_HOME = home;
  fs.mkdirSync(path.dirname(localFile()), { recursive: true });
  fs.writeFileSync(localFile(), JSON.stringify({ enabled: false }));
  const claims = [claim("agent-a", worktrees["agent-a"]), claim("agent-b", worktrees["agent-b"])];
  claims[0].status = { ...JSON.parse(claims[0].reason), checkout: "/remote/repo@remote-host" };
  const conflict = { with: "agent-a", with_branch: "work/a", with_checkout: claims[0].status?.checkout || "",
    files: [{ path: "repo/Dockerfile", lines: "1-1" }], since: new Date().toISOString() };
  setConflicts("agent-b", [conflict]);
  let scheduled = 0;
  try {
    const out = await onPrompt({
      hook_event_name: "UserPromptSubmit",
      prompt: "Edit Dockerfile",
      cwd: worktrees["agent-b"].dir,
    }, null, {
      cfg: { api: "https://api.test", apiKey: "test-key" },
      session: "agent-b",
      claims,
      scheduleScan({ input, session }) { scheduled++; assert.equal(input.cwd, worktrees["agent-b"].dir); assert.equal(session, "agent-b"); },
    });
    assert.match(out.hookSpecificOutput.additionalContext, /Memro predicts a conflict with agent-a/);
    assert.equal(scheduled, 1, "prompt-time detection starts in the background");
    assert.equal(readState("agent-b").conflicts[0].with, "agent-a");
    const ctx = { cfg: { api: "https://api.test" }, session: "agent-b", scheduleScan() {} };
    const cwd = worktrees["agent-b"].dir;
    assert.equal(await onToolDone({ hook_event_name: "PostToolUse", tool_name: "Edit", cwd }, null, ctx), null);
    setConflicts("agent-b", [{ ...conflict, files: [{ path: "repo/Dockerfile", lines: "4-8" }] }]);
    const echo = { session_id: "agent-a", intent: "Memro predicts a real merge conflict in repo/Dockerfile:2-4. Work elsewhere." };
    const updated = await onPrompt({ hook_event_name: "UserPromptSubmit", cwd }, null, { ...ctx, notices: [echo] });
    assert.match(updated.hookSpecificOutput.additionalContext, /Dockerfile:4-8/,
      "a changed line range is a new conflict while the delayed copy is deduplicated");
    setConflicts("agent-b", [{ ...conflict, files: [{ path: "repo/other.go", lines: "1-2" }] }]);
    const changed = await onPrompt({ hook_event_name: "UserPromptSubmit", cwd }, null, ctx);
    assert.match(changed.hookSpecificOutput.additionalContext, /other\.go/);
  } finally {
    if (oldHome === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = oldHome;
  }
});

test("cloud scan uses a detached worker and one lock per session", () => {
  const oldHome = process.env.MEMRO_HOME;
  const home = path.join(TEMP, "cloud-lock-state");
  process.env.MEMRO_HOME = home;
  fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
  fs.writeFileSync(localFile(), JSON.stringify({ enabled: false }));
  const spawnCalls = [];
  const spawnImpl = (command, args, options) => {
    spawnCalls.push({ command, args, options });
    return { once() {}, unref() { this.unreferenced = true; } };
  };
  const input = { cwd: TEMP, hook_event_name: "UserPromptSubmit" };
  const cfg = { api: "http://127.0.0.1", apiKey: "test-key" };
  try {
    assert.equal(startCloudConflictScan({ input, cfg, session: "cloud-lock", spawnImpl }), true);
    writeState("cloud-lock", { ...readState("cloud-lock"), conflict_tool_scan_at: 0 });
    assert.equal(startCloudConflictScan({ input, cfg, session: "cloud-lock", spawnImpl }), false,
      "a second worker cannot start while the session lock exists");
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].options.detached, true);
    assert.deepEqual(spawnCalls[0].options.stdio, "ignore");
    assert.equal(spawnCalls[0].options.windowsHide, true);
    assert.equal(spawnCalls[0].args[1], "--memro-conflict-worker");
  } finally {
    const lock = path.join(home, ".memro", "hooks", "conflict-scan-cloud-lock.lock");
    fs.rmSync(lock, { force: true });
    if (oldHome === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = oldHome;
  }
});

test("detached cloud scan delivers a same-function conflict before the peer commits", async (t) => {
  const { repo, worktrees } = setup("cloud-background-worker", { uncommittedSession: "agent-b", multiFile: false });
  const source = (value) => `package main\n\nfunc Start() string {\n  return "${value}"\n}\n`;
  fs.writeFileSync(path.join(worktrees["agent-a"].dir, "src", "service.go"), source("agent-a"));
  fs.writeFileSync(path.join(worktrees["agent-b"].dir, "src", "service.go"), source("agent-b"));
  git(worktrees["agent-a"].dir, "add", "src/service.go");
  git(worktrees["agent-a"].dir, "commit", "-qm", "agent A edits Start");
  const oldHome = process.env.MEMRO_HOME;
  const oldApi = process.env.MEMRO_API_URL;
  const oldKey = process.env.MEMRO_API_KEY;
  const oldNodeOptions = process.env.NODE_OPTIONS;
  const home = path.join(TEMP, "cloud-background-state");
  process.env.MEMRO_HOME = home;
  const extendedApiTimeout = new URL("../test-support/extended-api-timeouts.mjs", import.meta.url).href;
  process.env.NODE_OPTIONS = [oldNodeOptions, `--import=${extendedApiTimeout}`].filter(Boolean).join(" ");
  fs.mkdirSync(path.join(home, ".memro"), { recursive: true });
  fs.writeFileSync(localFile(), JSON.stringify({ enabled: false }));
  const claims = [claim("agent-a", worktrees["agent-a"], "repo-id", "src/service.go"),
    claim("agent-b", worktrees["agent-b"], "repo-id", "src/service.go")];
  let intents = [];
  let conflictNoticeAttempts = 0;
  const requests = [];
  let workerDone;
  let releaseScan;
  let scanStarted;
  const scanGate = new Promise((resolve) => { releaseScan = resolve; });
  const scanRequest = new Promise((resolve) => { scanStarted = resolve; });
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    const route = new URL(request.url, "http://127.0.0.1").pathname;
    requests.push({ route, body });
    if (route === "/coordination/active") {
      scanStarted();
      await scanGate;
      response.end(JSON.stringify({ claims, intents }));
      return;
    }
    if (route === "/coordination/conflict-notice") {
      conflictNoticeAttempts++;
      if (conflictNoticeAttempts === 1) {
        response.statusCode = 503;
        response.end(JSON.stringify({ error: "temporary notice delivery failure" }));
        return;
      }
      for (const recipient of [body.session_id, body.other_session]) {
        const sender = recipient === body.session_id ? body.other_session : body.session_id;
        intents.push({ id: `notice-${recipient}`, resource: `inbox/${recipient}`, session_id: sender, intent: body.message });
      }
    } else if (route === "/coordination/intent" && String(body.resource || "").startsWith("inbox/")) {
      intents.push({ id: `intent-${intents.length}`, resource: body.resource, session_id: body.session_id, intent: body.intent });
    }
    response.end(JSON.stringify({ notified: true, id: `message-${intents.length}` }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const api = `http://127.0.0.1:${server.address().port}`;
  process.env.MEMRO_API_URL = api;
  process.env.MEMRO_API_KEY = "test-key";
  fs.writeFileSync(path.join(home, ".memro", "credentials.json"), JSON.stringify({ api_url: api, api_key: "test-key" }));
  const base = git(repo, "rev-parse", "main");
  try {
    const post = await onToolDone({ hook_event_name: "PostToolUse", tool_name: "Edit", cwd: worktrees["agent-b"].dir }, null, {
      cfg: { api, apiKey: "test-key" }, session: "agent-b", tool: "codex",
      scheduleScan({ input, cfg, session, tool, state }) {
        assert.equal(startCloudConflictScan({ input, cfg, session, tool, state, spawnImpl(command, args, options) {
          // Keep the real child and worker, but retain it so the test can await completion.
          // Bound both startup and delivery. A hung worker must also settle
          // workerDone so the fixture releases its gate and closes the server.
          const child = spawn(command, args, { ...options, detached: false,
            signal: t.signal, timeout: 60_000, killSignal: "SIGKILL" });
          workerDone = new Promise((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`conflict worker exited ${code}`)));
          });
          return child;
        } }), true);
      },
    });
    assert.ok(workerDone, "the detached worker starts before the hook returns");
    await Promise.race([
      scanRequest,
      workerDone.then(() => assert.fail("worker exited before requesting active claims")),
    ]);
    assert.equal(post, null, "without a cached conflict, the hook returns no extra context");
    const detectedAt = readState("agent-b").conflict_tool_scan_at;
    assert.ok(detectedAt > 0, "the 60-second scan debounce is persisted before the child starts");
    const beforeThrottle = intents.length;
    await onToolDone({ hook_event_name: "PostToolUse", tool_name: "Bash", cwd: worktrees["agent-b"].dir }, null, {
      cfg: { api, apiKey: "test-key" }, session: "agent-b", tool: "codex",
    });
    assert.equal(intents.length, beforeThrottle, "a second tool event does not launch another scan");
    assert.equal(readState("agent-b").conflict_tool_scan_at, detectedAt);

    releaseScan();
    await workerDone;
    const delivered = intents.some((item) => item.resource === "inbox/agent-a" && /service\.go/.test(item.intent));
    const hookLog = path.join(home, ".memro", "hooks", "log.jsonl");
    assert.ok(delivered, "the detached merge-tree worker posts the precise peer inbox notice; " + JSON.stringify({
      intents, conflictNoticeAttempts, requests, state: readState("agent-b"), log: fs.existsSync(hookLog) ? fs.readFileSync(hookLog, "utf8").slice(-1500) : null,
      locks: fs.existsSync(path.join(home, ".memro", "hooks")) ? fs.readdirSync(path.join(home, ".memro", "hooks")) : [],
    }));
    assert.equal(git(worktrees["agent-b"].dir, "rev-parse", "HEAD"), base, "the notice arrives before agent B commits");

    const peer = await onToolStart({ hook_event_name: "PreToolUse", tool_name: "Edit", cwd: worktrees["agent-a"].dir }, {
      cfg: { api, apiKey: "test-key" }, session: "agent-a", tool: "codex",
    });
    assert.equal(peer, null, "predictions are silent during a turn");
    const promptReply = await onPrompt({ hook_event_name: "UserPromptSubmit", cwd: worktrees["agent-a"].dir }, null, {
      session: "agent-a", notices: intents.filter((item) => item.resource === "inbox/agent-a"), scheduleScan() {},
    });
    assert.match(promptReply.hookSpecificOutput.additionalContext, /conflict with agent-b.*service\.go/);
    assert.equal(conflictNoticeAttempts, 2, "one bounded retry recovers the transient delivery error");
    assert.equal(intents.length, 2, "one server notice already reaches both inboxes");
    const lockFile = path.join(home, ".memro", "hooks", "conflict-scan-agent-b.lock");
    assert.equal(fs.existsSync(lockFile), false, "the worker releases its session lock when it finishes");
    assert.match(git(worktrees["agent-b"].dir, "status", "--porcelain"), /src\/service\.go/);
    git(worktrees["agent-b"].dir, "add", "src/service.go");
    git(worktrees["agent-b"].dir, "commit", "-m", "agent B commits after inbox notice");
  } finally {
    releaseScan();
    if (oldHome === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = oldHome;
    if (oldApi === undefined) delete process.env.MEMRO_API_URL; else process.env.MEMRO_API_URL = oldApi;
    if (oldKey === undefined) delete process.env.MEMRO_API_KEY; else process.env.MEMRO_API_KEY = oldKey;
    if (oldNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = oldNodeOptions;
    await new Promise((resolve) => server.close(resolve));
  }
});

test("an old feature branch in the primary checkout doesn't add main's lines to a conflict", async () => {
  const { repo, worktrees } = setup("old-primary", { multiFile: false });
  const [a, b] = Object.values(worktrees).map((tree) => tree.dir);
  // The primary checkout sits on a branch from before main changed line one.
  git(repo, "branch", "old-fix");
  const body = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  fs.writeFileSync(path.join(repo, "Dockerfile"), ["changed on main", ...body].join("\n") + "\n");
  git(repo, "commit", "-qam", "main moves");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  for (const dir of [a, b]) {
    git(dir, "reset", "-q", "--hard", "main");
    git(dir, "clean", "-qfd");
    fs.writeFileSync(path.join(dir, "Dockerfile"), ["changed on main", ...body.slice(0, 19), `last line by ${path.basename(dir)}`].join("\n") + "\n");
    git(dir, "commit", "-qam", "edit the last line");
  }
  git(repo, "checkout", "-q", "old-fix");
  const tag = (dir) => ({ checkout: `${dir}@${os.hostname()}`, branch: "" });
  const files = await predictLocalPair({ cwd: a, first: tag(a), second: tag(b), root: a, firstRoot: a, secondRoot: b });
  assert.deepEqual(files.map((f) => [f.path, f.lines]), [["Dockerfile", ["21-21"]]]);
});

test("inherited main changes belong to neither agent, even if they edit the same file elsewhere", async (t) => {
  const { repo, worktrees } = setup("inherited-main", { multiFile: false, uncommittedSession: "agent-b" });
  const oldHome = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = fs.mkdtempSync(path.join(TEMP, "forks-"));
  t.after(() => { if (oldHome === undefined) delete process.env.MEMRO_HOME; else process.env.MEMRO_HOME = oldHome; });
  const stale = worktrees["agent-a"].dir;
  const fresh = worktrees["agent-b"].dir;
  const claims = Object.entries(worktrees).map(([session, tree]) => claim(session, tree));
  git(fresh, "restore", "Dockerfile");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  fs.writeFileSync(path.join(repo, "Dockerfile"), "FROM main\nRUN setup\nCMD start\n");
  git(repo, "commit", "-qam", "main changes line one");
  git(fresh, "merge", "--ff-only", "main");
  fs.appendFileSync(path.join(fresh, "src", "service.go"), "// fresh agent\n");
  git(fresh, "commit", "-qam", "only service on the fresh branch");
  assert.deepEqual(changedRanges(fresh).map((f) => f.path), ["repo/src/service.go"]);
  assert.deepEqual(await changedRangesAsync(fresh), changedRanges(fresh));
  const notices = [];
  const scan = (sessionId) => detectConflicts({ sessionId, cwd: worktrees[sessionId].dir, claims, budgetMs: SCAN_TEST_BUDGET_MS,
    notify: (notice) => notices.push(notice) });
  assert.deepEqual((await scan("agent-b")).conflicts, []);
  assert.deepEqual((await scan("agent-a")).conflicts, []);
  assert.equal(await staleBaseNotice(stale, "agent-a", { budgetMs: SCAN_TEST_BUDGET_MS }), "", "the stale checkout is clean");
  assert.equal(await staleBaseNotice(fresh, "agent-b", { budgetMs: SCAN_TEST_BUDGET_MS }), "");
  fs.writeFileSync(path.join(fresh, "Dockerfile"), "FROM main\nRUN setup\nCMD fresh\n");
  assert.deepEqual((await scan("agent-b")).conflicts, [], "the fresh branch only changed line three");
  assert.deepEqual(notices, []);
  fs.writeFileSync(path.join(fresh, "Dockerfile"), "FROM fresh\nRUN setup\nCMD fresh\n");
  assert.deepEqual((await scan("agent-b")).conflicts[0].files, [{ path: "repo/Dockerfile", lines: "1-1" }]);
  fs.appendFileSync(path.join(stale, "Dockerfile"), "RUN build\n");
  git(stale, "add", "Dockerfile");
  assert.match(await staleBaseNotice(stale, "agent-a", { budgetMs: SCAN_TEST_BUDGET_MS }), /main moved.*Dockerfile/);
});

test("changes already merged to the default branch are no longer attributed to that worktree", async (t) => {
  const { repo, worktrees } = setup("merged-worktree-change", { multiFile: false });
  const claims = Object.entries(worktrees).map(([session, tree]) => claim(session, tree));
  git(repo, "merge", "--ff-only", "work/a");
  const notices = [];
  const result = await detectConflicts({ cwd: worktrees["agent-b"].dir, sessionId: "agent-b", claims, budgetMs: SCAN_TEST_BUDGET_MS,
    setConflicts() {}, notify: (notice) => notices.push(notice) });
  assert.deepEqual(result.conflicts, []);
  assert.equal(notices.length, 0);
});

test("a removed local worktree's stale published files are ignored", async () => {
  const { worktrees } = setup("removed-worktree", { multiFile: false });
  const missing = path.join(TEMP, "removed-agent-worktree");
  const claims = [claim("agent-a", worktrees["agent-a"]),
    claim("agent-b", { dir: missing, branch: "work/b" })];
  const notices = [];
  const result = await detectConflicts({ cwd: worktrees["agent-a"].dir, sessionId: "agent-a", claims, budgetMs: SCAN_TEST_BUDGET_MS,
    setConflicts() {}, notify: (notice) => notices.push(notice) });
  assert.deepEqual(result.conflicts, []);
  assert.equal(notices.length, 0);
});

test("a predicted pair is notified once for identical files and lines, then when lines change", async (t) => {
  const { worktrees } = setup("dedup-pair", { multiFile: false });
  const oldHome = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = fs.mkdtempSync(path.join(TEMP, "pair-"));
  t.after(() => { if (oldHome === undefined) delete process.env.MEMRO_HOME; else process.env.MEMRO_HOME = oldHome; });
  const claims = Object.entries(worktrees).map(([session, tree]) => claim(session, tree));
  const notices = [];
  const scan = (sessionId, files) => detectConflicts({ sessionId, cwd: worktrees[sessionId].dir, claims, budgetMs: SCAN_TEST_BUDGET_MS,
    predictPair: () => files, notify: (notice) => notices.push(notice) });
  const file = (path, line) => ({ path, lines: [line] });
  const first = await scan("agent-a", [file("one", "1-2"), file("two", "2-3")]);
  await scan("agent-b", [file("two", "2-3"), file("one", "1-2")]);
  for (let i = 0; i < 100; i++) await scan("agent-a", [file("two", "2-3"), file("one", "1-2")]);
  assert.equal(notices.length, 1);
  assert.equal(readState("agent-a").conflicts[0].since, first.conflicts[0].since);
  await scan("agent-a", [file("one", "1-3"), file("two", "2-3")]);
  assert.equal(notices.length, 2, "a changed line range is material");
  assert.notEqual(notices[0].resource, notices[1].resource, "the server must not rate-limit a changed set");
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
    budgetMs: SCAN_TEST_BUDGET_MS,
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

test("ended sessions are not compared", async () => {
  const { worktrees } = setup("ended-skip", { multiFile: false });
  const withState = (c, state) => ({ ...c, reason: JSON.stringify({ ...JSON.parse(c.reason), state }) });
  const claims = [
    claim("agent-a", worktrees["agent-a"]),
    withState(claim("agent-b", worktrees["agent-b"]), "finished"),
    withState(claim("agent-c", worktrees["agent-b"]), "crashed"),
    withState(claim("agent-d", worktrees["agent-b"]), "working"),
  ];
  const compared = [];
  await detectConflicts({
    cwd: worktrees["agent-a"].dir,
    sessionId: "agent-a",
    claims,
    budgetMs: 10_000,
    predictPair({ second }) { compared.push(second.session); return []; },
    setConflicts() {},
  });
  assert.deepEqual(compared, ["agent-d"]);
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

test("stopping drains the running conflict scan and discards queued work", async () => {
  let release;
  const calls = [];
  const scheduler = createConflictScheduler(input => new Promise(resolve => {
    calls.push(input);
    release = resolve;
  }));
  scheduler.changed("active");
  const active = scheduler.scanNow();
  scheduler.changed("pending");
  let done = false;
  const stop = scheduler.stop().then(() => { done = true; });
  await Promise.resolve();
  assert.equal(done, false);
  release();
  await Promise.all([active, stop]);
  assert.equal(done, true);
  assert.deepEqual(calls, ["active"]);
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

test("changed paths prove two agents can't conflict only when both lists are known", () => {
  const a = [{ path: "repo/a.js", lines: ["1-1"] }];
  const b = [{ path: "repo/b.js", lines: ["1-1"] }];
  assert.equal(changedPathsDisjoint(a, b), true);
  assert.equal(changedPathsDisjoint(a, [...b, { path: "repo/a.js", lines: ["9-9"] }]), false, "same file, any lines: let merge-tree decide");
  assert.equal(changedPathsDisjoint(a, []), false, "unknown files are not proof");
  const full = Array.from({ length: 100 }, (_, i) => ({ path: `repo/f${i}.js`, lines: ["1-1"] }));
  assert.equal(changedPathsDisjoint(full, b), false, "a list cut at the cap may hide the shared file");
});

test("local agents with no changed file in common skip merge-tree", async () => {
  const { worktrees } = setup("disjoint-skip", { multiFile: false });
  const b = claim("agent-b", worktrees["agent-b"]);
  b.reason = JSON.stringify({ ...JSON.parse(b.reason), changed_files: [{ path: "repo/src/service.go", lines: ["3-3"] }] });
  let pairCalls = 0;
  const result = await detectConflicts({
    cwd: worktrees["agent-a"].dir, sessionId: "agent-a", claims: [claim("agent-a", worktrees["agent-a"]), b], budgetMs: 10_000,
    predictPair() { pairCalls++; return []; }, setConflicts() {},
  });
  assert.equal(pairCalls, 0);
  assert.deepEqual(result.conflicts, []);
});

test("the conflict monitor scans only the agent that changed, and everyone on a full scan", async () => {
  const { worktrees } = setup("monitor-targeted", { multiFile: false });
  const claims = [claim("agent-a", worktrees["agent-a"]), claim("agent-b", worktrees["agent-b"])];
  const scanned = [];
  // Timers never fire on their own: the test runs each scan with scanNow and waits for it.
  const timers = { setTimeout() { return { unref() {} }; }, clearTimeout() {}, setInterval() { return { unref() {} }; }, clearInterval() {} };
  // A busy machine can use up the normal scan budget, and a partial scan reports fewer agents.
  const monitor = startConflictMonitor({ getClaims: () => claims, setConflicts: (session) => scanned.push(session), timers, budgetMs: 600_000 });
  await monitor.scanNow();
  assert.deepEqual(new Set(scanned), new Set(["agent-a", "agent-b"]), "the first scan covers every local agent");
  const full = scanned.length;
  scanned.length = 0;
  monitor.changed({ session: "agent-b" });
  await monitor.scanNow();
  assert.ok(scanned.length < full, `a targeted scan does less work (${scanned.length} vs ${full})`);
  assert.equal(scanned[0], "agent-b");
  monitor.stop();
});

test("verified local adapter terminal-gone sessions end and release their holds", async () => {
  const claims = [
    { resource: "agents/codex:gone", session_id: "codex:gone", heartbeat_at: "2026-12-22T00:00:00Z", status: { machine: os.hostname(), state: "idle", workspace: { kind: "orca", id: "term-gone", verified: true } } },
    { resource: "repo/file.go", session_id: "codex:gone" },
  ];
  const timers = { setTimeout() { return { unref() {} }; }, clearTimeout() {}, setInterval() { return { unref() {} }; }, clearInterval() {} };
  const ended = [];
  const monitor = startConflictMonitor({ getClaims: () => claims, setConflicts() {}, timers,
    probeTerminal: async (workspace) => workspace.id === "term-gone" ? "gone" : "alive",
    endSession: async (session) => { ended.push(session); claims.splice(1, 1); },
  });
  await monitor.scanNow(); monitor.stop();
  assert.deepEqual(ended, ["codex:gone"]);
  assert.equal(claims.some((claim) => claim.resource === "repo/file.go"), false, "session end releases its file hold");
});

test("adapter terminal-alive sessions are untouched", async () => {
  const claim = { resource: "agents/codex:alive", session_id: "codex:alive", status: { machine: os.hostname(), state: "working", workspace: { kind: "herdr", id: "pane-alive", verified: true } } };
  const ended = [];
  const timers = { setTimeout() { return { unref() {} }; }, clearTimeout() {}, setInterval() { return { unref() {} }; }, clearInterval() {} };
  const monitor = startConflictMonitor({ getClaims: () => [claim], setConflicts() {}, timers,
    probeTerminal: async () => "alive", endSession: async (session) => ended.push(session) });
  await monitor.scanNow(); monitor.stop();
  assert.deepEqual(ended, []);
});

test("adapter sessions from another machine are untouched", async () => {
  const claim = { resource: "agents/codex:remote", session_id: "codex:remote", status: { machine: "some-other-machine", state: "idle", workspace: { kind: "orca", id: "term-remote", verified: true } } };
  const probed = []; const ended = [];
  const timers = { setTimeout() { return { unref() {} }; }, clearTimeout() {}, setInterval() { return { unref() {} }; }, clearInterval() {} };
  const monitor = startConflictMonitor({ getClaims: () => [claim], setConflicts() {}, timers,
    probeTerminal: async () => { probed.push(true); return "gone"; }, endSession: async (session) => ended.push(session) });
  await monitor.scanNow(); monitor.stop();
  assert.deepEqual(probed, []); assert.deepEqual(ended, []);
});

test("adapter errors leave sessions untouched", async () => {
  const claim = { resource: "agents/codex:error", session_id: "codex:error", status: { machine: os.hostname(), state: "idle", workspace: { kind: "orca", id: "term-error", verified: true } } };
  const ended = [];
  const timers = { setTimeout() { return { unref() {} }; }, clearTimeout() {}, setInterval() { return { unref() {} }; }, clearInterval() {} };
  const monitor = startConflictMonitor({ getClaims: () => [claim], setConflicts() {}, timers,
    probeTerminal: async () => { throw new Error("adapter unavailable"); }, endSession: async (session) => ended.push(session) });
  await monitor.scanNow(); monitor.stop();
  assert.deepEqual(ended, []);
});

test("a reused Herdr or Orca terminal ends the old session only on a positive session mismatch", () => {
  const claim = { session_id: "opencode:ses_0123456789abcdef", status: {} };
  const herdr = (actual) => probeClosedTerminal({ kind: "herdr", id: "pane-1", verified: true }, claim,
    () => JSON.stringify({ result: { agent: { pane_id: "pane-1", agent_session: { value: actual } } } }));
  assert.equal(herdr("ses_0123456789abcdef"), "alive");
  assert.equal(herdr("ses_fedcba9876543210"), "gone");
  assert.equal(probeClosedTerminal({ kind: "herdr", id: "pane-1", verified: true }, claim, () => JSON.stringify({ result: { agent: { pane_id: "pane-1" } } })), "unknown");

  const orca = (actual) => probeClosedTerminal({ kind: "orca", id: "term-1", verified: true }, claim,
    () => JSON.stringify({ ok: true, result: { terminal: { connected: true, sessionId: actual } } }));
  assert.equal(orca("ses_fedcba9876543210"), "gone");
  assert.equal(orca("ses_0123456789abcdef"), "alive");
  assert.equal(probeClosedTerminal({ kind: "orca", id: "term-1", verified: true }, claim,
    () => JSON.stringify({ ok: true, result: { terminal: { connected: true } } })), "alive", "missing session metadata is not evidence of a mismatch");
});

test("OpenCode terminal probes recognize the published session and report gone when it is absent", () => {
  const workspace = { kind: "opencode", id: "session-handle", verified: true };
  const claim = { session_id: "opencode:ses_0123456789abcdef", status: {} };
  const run = (sessions) => () => JSON.stringify(sessions);
  assert.equal(probeClosedTerminal(workspace, claim, run([{ id: "ses_0123456789abcdef" }])), "alive");
  assert.equal(probeClosedTerminal(workspace, claim, run([{ id: "ses_fedcba9876543210" }])), "gone");
  assert.equal(probeClosedTerminal(workspace, { status: {} }, run([])), "unknown", "without a published session identity, the probe cannot decide");
});

test("a repeated scan failure is logged once per 10 minutes, then with how many were skipped", async () => {
  const { debugFailure } = await import("../src/conflicts.js");
  const previous = process.env.MEMRO_HOOKS_DIR;
  process.env.MEMRO_HOOKS_DIR = fs.mkdtempSync(path.join(TEMP, "repeat-log-"));
  try {
    const t = Date.parse("2026-12-21T10:00:00Z");
    debugFailure("scan-budget", "skipped 89 remaining live agents", t);
    debugFailure("scan-budget", "skipped 91 remaining live agents", t + 5_000);
    debugFailure("scan-budget", "skipped 93 remaining live agents", t + 60_000);
    debugFailure("git-top", "Command failed", t + 60_000);
    const read = () => fs.readFileSync(path.join(process.env.MEMRO_HOOKS_DIR, "log.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(read().map((l) => l.operation), ["scan-budget", "git-top"], "only a new kind of failure is written");
    debugFailure("scan-budget", "skipped 95 remaining live agents", t + 11 * 60_000);
    assert.equal(read().at(-1).repeated, 2);
  } finally {
    if (previous === undefined) delete process.env.MEMRO_HOOKS_DIR;
    else process.env.MEMRO_HOOKS_DIR = previous;
  }
});

test("a prompt that names files publishes them as the agent's inferred plan; one that doesn't hears nothing", async () => {
  const { worktrees } = setup("inferred-plan", { multiFile: false });
  const oldHome = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = fs.mkdtempSync(path.join(TEMP, "inferred-home-"));
  const published = [];
  const prompt = (text, session, claims = []) => onPrompt({ hook_event_name: "UserPromptSubmit", prompt: text, cwd: worktrees["agent-a"].dir }, null, {
    cfg: { api: "https://api.test", apiKey: "k" }, session, claims, scheduleScan() {},
    async publishPlan(p) { published.push(p); return true; },
  });
  try {
    const named = await prompt("Fix the retry loop in src/service.go and the Dockerfile", "agent-a");
    assert.deepEqual(published.map((p) => p.paths), [["src/service.go"]]); // paths with a folder or a known extension
    assert.equal(published[0].session, "agent-a");
    assert.match(named.hookSpecificOutput.additionalContext, /Memro noted the paths this task names as your plan/);
    const held = await prompt("Update src/service.go", "agent-b", [
      { resource: "repo/src/service.go", session_id: "agent-a", expires_at: new Date(Date.now() + 60000).toISOString() },
    ]);
    assert.match(held.hookSpecificOutput.additionalContext, /agent-a holds src\/service\.go and should go first/);
    const vague = await prompt("Make checkout faster", "agent-b");
    assert.equal(published.length, 2, "nothing named, nothing published");
    assert.doesNotMatch(vague?.hookSpecificOutput?.additionalContext || "", /memro-cli plan/); // #492: no reminder on every prompt
  } finally {
    if (oldHome === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = oldHome;
  }
});

test("a worktree hears once when main changed files it changes too, and not for unrelated changes", async () => {
  const { repo, worktrees } = setup("stale-base", { multiFile: false });
  const oldHome = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = fs.mkdtempSync(path.join(TEMP, "stale-home-"));
  try {
    const a = worktrees["agent-a"].dir;
    assert.equal(await staleBaseNotice(a, "agent-a", { budgetMs: SCAN_TEST_BUDGET_MS }), "", "main hasn't moved");
    fs.writeFileSync(path.join(repo, "src", "service.go"), "package main\n\nfunc Start() {\n  println(\"main\")\n}\n");
    git(repo, "commit", "-qam", "unrelated change on main");
    assert.equal(await staleBaseNotice(a, "agent-a", { budgetMs: SCAN_TEST_BUDGET_MS }), "", "main moved, but not in a file this branch changes");
    fs.writeFileSync(path.join(repo, "Dockerfile"), "FROM main-image\nRUN setup\nCMD start\n");
    git(repo, "commit", "-qam", "main changes the Dockerfile");
    assert.equal(git(a, "status", "--porcelain"), "");
    assert.equal(await staleBaseNotice(a, "agent-a", { budgetMs: SCAN_TEST_BUDGET_MS }), "", "history alone is not an active edit");
    fs.appendFileSync(path.join(a, "Dockerfile"), "RUN install\n");
    assert.match(await staleBaseNotice(a, "agent-a", { budgetMs: SCAN_TEST_BUDGET_MS }), /main moved 2 commits since this branch split off and changed files you're changing too: Dockerfile\. Rebase now/);
    assert.equal(await staleBaseNotice(a, "agent-a", { budgetMs: SCAN_TEST_BUDGET_MS }), "", "once per tip of main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "main moves again");
    assert.match(await staleBaseNotice(a, "agent-a", { budgetMs: SCAN_TEST_BUDGET_MS }), /main moved 3 commits/, "a new tip of main reminds again");
    assert.equal(await staleBaseNotice(repo, "main-agent", { budgetMs: SCAN_TEST_BUDGET_MS }), "", "the main checkout itself is never stale");
  } finally {
    if (oldHome === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = oldHome;
  }
});

test("worktree ownership follows file holds, not a background process's folder (#358)", () => {
  const root = path.join(TEMP, "owned-by-editor");
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "index.html"), "<p>x</p>\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const dir = path.join(TEMP, "owned-by-editor-wt");
  git(root, "worktree", "add", "-q", "-b", "site", dir);
  const checkout = `${dir.replace(/\\/g, "/")}@${os.hostname()}`;
  const status = (session) => ({ resource: `agents/${session}`, session_id: session, reason: JSON.stringify({ branch: "site", checkout, repo_id: "r" }) });
  const hold = (session) => ({ resource: "site/index.html", session_id: session, reason: `editing [${checkout}]` });
  // Claude only started a preview server there: it reports that folder but holds nothing.
  // Codex edited the files and holds them, so Codex may commit its own branch.
  const claims = [status("claude:preview"), status("codex:editor"), hold("codex:editor")];
  assert.equal(ownedWorktreeWrite({ command: "git add -A && git commit -m site", cwd: dir, sessionId: "codex:editor", claims }), null);
  // A stale file hold must neither confer nor defeat the sole-editor exception.
  const write = (...holds) => ownedWorktreeWrite({ command: "git add -A", cwd: dir, sessionId: "codex:editor", claims: [status("claude:preview"), ...holds] });
  const live = { ...hold("codex:editor"), expires_at: new Date(Date.now() + 60000).toISOString() };
  const peer = hold("claude:preview");
  assert.equal(write(live, peer)?.owner, "claude:preview");
  for (const stale of [{ released_at: new Date().toISOString() }, { expires_at: new Date(0).toISOString() }, { expires_at: "invalid" }]) {
    assert.equal(write({ ...live, ...stale })?.owner, "claude:preview");
    assert.equal(write(live, { ...peer, ...stale }), null);
  }
  // The preview session, which edited nothing, is still kept out of Codex's work.
  assert.equal(ownedWorktreeWrite({ command: "git commit -m x", cwd: dir, sessionId: "claude:preview", claims })?.owner, "codex:editor");
  // Nobody holds files: the reported folder still decides, as before.
  assert.equal(ownedWorktreeWrite({ command: "git commit -m x", cwd: dir, sessionId: "codex:editor", claims: [status("claude:preview")] })?.owner, "claude:preview");
  // A person's approval opens the worktree to other sessions until it expires.
  const prev = process.env.MEMRO_HOOKS_DIR;
  process.env.MEMRO_HOOKS_DIR = path.join(TEMP, "allow-hooks");
  try {
    const now = Date.now();
    allowWorktree(dir, 10, now);
    const allowed = allowedWorktrees(now + 60_000);
    assert.equal(ownedWorktreeWrite({ command: "git commit -m x", cwd: dir, sessionId: "claude:preview", claims, allowed }), null);
    assert.equal(allowedWorktrees(now + 11 * 60_000).size, 0, "approval expires");
  } finally {
    if (prev === undefined) delete process.env.MEMRO_HOOKS_DIR; else process.env.MEMRO_HOOKS_DIR = prev;
  }
});

test("a squash-merged stale checkout predicts no conflict; a real new edit on it still does (#334)", async () => {
  const repo = path.join(TEMP, "squash-stale");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const write = (dir, text) => fs.writeFileSync(path.join(dir, "guard.js"), `${text}\n`);
  write(repo, "const mode = 'base';");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const stale = path.join(TEMP, "squash-stale-old");
  git(repo, "worktree", "add", "-q", "-b", "old-feature", stale);
  write(stale, "const mode = 'feature';");
  git(stale, "commit", "-qam", "feature");
  // main squash-merges the feature (same content, new commit), then rewrites the line again.
  write(repo, "const mode = 'feature';");
  git(repo, "commit", "-qam", "Squash: feature");
  write(repo, "const mode = 'rewritten on main';");
  git(repo, "commit", "-qam", "main moves on");
  const fresh = path.join(TEMP, "squash-stale-new");
  git(repo, "worktree", "add", "-q", "-b", "new-work", fresh);
  write(fresh, "const mode = 'new work';");
  git(fresh, "commit", "-qam", "new work");
  const agent = (dir, branch) => ({ session: branch, branch, checkout: `${dir.replace(/\\/g, "/")}@${os.hostname()}`, repo_id: "r" });
  const pair = () => predictLocalPair({ cwd: stale, first: agent(stale, "old-feature"), second: agent(fresh, "new-work"), repo: "repo", deadline: Date.now() + SCAN_TEST_BUDGET_MS });
  assert.deepEqual(await pair(), [], "the stale checkout's only change already landed on main");
  write(stale, "const mode = 'a new edit on the stale branch';");
  const real = await pair();
  assert.equal(real?.length, 1, "a real new edit on the stale checkout still warns");
  assert.equal(real[0].path, "repo/guard.js");
});

test("a checkout git refuses is reported as an error, not as no changes (#491)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-broken-git-"));
  fs.writeFileSync(path.join(dir, ".git"), "gitdir: " + path.join(dir, "missing") + "\n");
  const snapshot = await changedSnapshotAsync(dir, "HEAD", true);
  assert.deepEqual(snapshot.files, []);
  assert.match(snapshot.error || "", /not a git repository|git/i);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("parent workspace prompts publish scoped plans and check each child repository", async (t) => {
  const parent = fs.mkdtempSync(path.join(TEMP, "workspace-"));
  const previous = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = parent;
  t.after(() => {
    if (previous === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = previous;
  });
  const ids = [];
  for (const name of ["api", "web"]) {
    const dir = path.join(parent, name);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    git(dir, "remote", "add", "origin", `https://example.test/${name}/shop.git`);
    fs.writeFileSync(path.join(dir, "src", "cart.js"), "");
    ids.push(planRepoKey("", dir));
  }
  fs.writeFileSync(path.join(parent, "private.md"), "");
  const sent = [], queried = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init.method === "POST") {
      sent.push(JSON.parse(init.body));
      return Response.json({ granted: true });
    }
    const id = new URL(url).searchParams.get("repo_id");
    queried.push(id);
    return Response.json({ claims: id === ids[1] ? [
      { resource: "shop/src/cart.js", session_id: "codex:web", repo_id: id },
      { resource: "shop/src/cart.js", session_id: "codex:me", repo_id: id },
    ] : [] });
  });
  const out = await onPrompt({ hook_event_name: "UserPromptSubmit", cwd: parent,
    prompt: "Edit api/src/cart.js and web/src/cart.js and private.md" }, null, {
    cfg: { api: "https://api.test", apiKey: "k" }, session: "codex:me", claims: [], scheduleScan() {}, staleBaseText: "",
  });
  assert.deepEqual(sent.map((p) => p.repo_id).sort(), [...ids].sort());
  assert.deepEqual(queried.sort(), [...ids].sort());
  for (const p of sent) {
    assert.deepEqual(decodePlan(p.intent).paths, ["src/cart.js"]);
    assert.ok(p.resource.startsWith("plans/" + p.repo_id + "/"));
  }
  const note = out.hookSpecificOutput.additionalContext;
  assert.match(note, /web.*codex:web/s);
  assert.doesNotMatch(note, /private.md|codex:me/);
});
