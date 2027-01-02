// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "../src/child.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolateGit } from "../test-support/git-env.js";

const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "memro-land-test-"));
after(() => fs.rmSync(TEST_DIR, { recursive: true, force: true }));
isolateGit(TEST_DIR);
process.env.HOME = path.join(TEST_DIR, "home");
process.env.MEMRO_LAND_WAIT_SECONDS = "0";
const { main } = await import("../src/cli.js");
const { landDone, normalizeCheckout, sameCheckout } = await import("../src/landdone.js");

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

/** A repo on main with two worktrees, a and b, each changing line 1 of f.txt to its own name. */
function setup(name) {
  const repo = path.join(TEST_DIR, name);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "f.txt"), "one\ntwo\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  for (const b of ["a", "b"]) {
    git(repo, "worktree", "add", "-q", "-b", b, path.join(TEST_DIR, `${name}-${b}`));
    fs.writeFileSync(path.join(TEST_DIR, `${name}-${b}`, "f.txt"), `${b}\ntwo\n`);
    git(path.join(TEST_DIR, `${name}-${b}`), "commit", "-qam", `${b} change`);
  }
  return repo;
}

/** Run `land` in a folder against a fake Memro API; returns what it printed and the API calls. */
async function land(cwd, { granted = true, active = [], args = [], handoffStatus = 200 } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ route: new URL(url).pathname, body: JSON.parse(init.body || "{}") });
    const route = new URL(url).pathname;
    const data = route.endsWith("/claim") ? { granted, lease_id: "test-lease", handoff_id: "prior-note", holder_session: "land:other", intent: "landing other on main" }
      : route.endsWith("/active") ? { claims: active } : {};
    return new Response(JSON.stringify(data), { status: route.endsWith("/handoff") ? handoffStatus : 200 });
  };
  const out = [];
  const log = console.log;
  console.log = (s) => out.push(s);
  const was = process.cwd();
  process.chdir(cwd);
  process.exitCode = 0;
  try {
    try { await main(["land", "--key", "memro_sk_test", "--local", ...args]); }
    catch (err) { out.push(err.message); process.exitCode = 1; }
  } finally {
    process.chdir(was);
    console.log = log;
  }
  const code = process.exitCode;
  process.exitCode = 0;
  return { out: out.join("\n"), calls, code };
}

test("land fast-forwards main and hands the lease off with a note", async () => {
  const repo = setup("ok");
  const r = await land(`${repo}-a`);
  assert.match(r.out, /Landed a on main/);
  assert.equal(git(repo, "log", "-1", "--format=%s"), "a change");
  assert.equal(r.calls[0].route, "/coordination/claim");
  assert.equal(r.calls[0].body.resource, "land/ok"); // the repo folder's name, as there's no origin
  assert.equal(r.calls.at(-1).body.lease_id, "test-lease");
  assert.equal(r.calls.at(-1).body.handoff_ack, "prior-note");
  assert.match(r.calls.at(-1).body.summary, /land:a landed a: a change/);
});

test("a full queue reports the unconfirmed note after the branch landed", async () => {
  const repo = setup("full-queue");
  const r = await land(`${repo}-a`, { handoffStatus: 409 });
  assert.match(r.out, /Landed a on main/);
  assert.match(r.out, /Could not confirm the landing note .*409/);
  assert.equal(r.code, 1);
});

test("a conflict stops the rebase, keeps the lease and shows what landed", async () => {
  const repo = setup("conflict");
  await land(`${repo}-a`);
  const r = await land(`${repo}-b`, { args: ["--done"] });
  assert.equal(r.code, 1);
  assert.match(r.out, /Conflicts rebasing b onto main in: f.txt/);
  assert.match(r.out, /a change/);
  assert.ok(!r.calls.some((c) => c.route === "/coordination/handoff"));
  assert.equal(git(repo, "log", "-1", "--format=%s"), "a change"); // main untouched
  assert.equal(fs.existsSync(`${repo}-b`), true, "a failed land never removes its worktree");
});

test("waits its turn: another agent landing leaves the branch untouched", async () => {
  const repo = setup("busy");
  const r = await land(`${repo}-a`, { granted: false });
  assert.equal(r.code, 2);
  assert.match(r.out, /land:other is still landing/);
  assert.equal(git(repo, "log", "-1", "--format=%s"), "base");
});

test("a stacked PR waits until its configured base has landed", async () => {
  const repo = setup("stacked");
  git(`${repo}-b`, "config", "branch.b.memro.base", "a");
  const r = await land(`${repo}-b`);
  assert.equal(r.code, 2);
  assert.match(r.out, /stacked on a, which has not landed on main yet/);
  assert.equal(git(repo, "log", "-1", "--format=%s"), "base");
  assert.equal(r.calls.length, 0, "a child branch never enters the queue before its parent");
});

test("landing tells live agents with overlapping changed ranges to rebase and rerun tests", async () => {
  const repo = setup("notify-overlap");
  const other = "codex:peer";
  const active = [{ resource: `agents/${other}`, session_id: other, repo_id: "repo-id", status: {
    changed_files: [{ path: "notify-overlap/f.txt", lines: ["1-1"] }],
  } }];
  const r = await land(`${repo}-a`, { active });
  const message = r.calls.find((call) => call.route === "/coordination/intent");
  assert.equal(message.body.resource, `inbox/${other}`);
  assert.match(message.body.intent, /Rebase your branch onto main and rerun your tests/);
  assert.match(message.body.intent, /notify-overlap\/f.txt:1-1/);
});

/** Two worktrees that change different files: Git merges them cleanly. */
function setupClean(name) {
  const repo = path.join(TEST_DIR, name);
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "x.txt"), "x\n");
  fs.writeFileSync(path.join(repo, "y.txt"), "y\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  for (const [b, file] of [["a", "x.txt"], ["b", "y.txt"]]) {
    const dir = path.join(TEST_DIR, `${name}-${b}`);
    git(repo, "worktree", "add", "-q", "-b", b, dir);
    fs.writeFileSync(path.join(dir, file), "changed\n");
    git(dir, "commit", "-qam", `${b} change`);
  }
  return repo;
}

// Each change passes alone; together they break: the case Git can't see (ADR 0047 §6, #185).
const bothChangedFails = `node -e "const f=require('fs');process.exit(f.readFileSync('x.txt','utf8')==='changed\\n'&&f.readFileSync('y.txt','utf8')==='changed\\n'?1:0)"`;

test("land runs the tests on the combined result and refuses a clean merge that breaks them", async () => {
  const repo = setupClean("combined");
  const first = await land(`${repo}-a`, { args: ["--test", bothChangedFails] });
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /Testing a on top of main/);
  assert.match(first.out, /Landed a on main/);
  const second = await land(`${repo}-b`, { args: ["--test", bothChangedFails] });
  assert.equal(second.code, 1);
  assert.match(second.out, /The tests failed on b combined with main\. Nothing landed/);
  assert.equal(git(repo, "log", "-1", "--format=%s"), "a change", "main keeps only a");
  assert.ok(second.calls.some((c) => c.route === "/coordination/release"), "the lease is released for the next lander");
  assert.ok(!second.calls.some((c) => c.route === "/coordination/handoff"));
});

test("the test command comes from the main checkout's .memro/land-test, not the branch's", async () => {
  const repo = setupClean("gate");
  fs.mkdirSync(path.join(repo, ".memro"));
  fs.writeFileSync(path.join(repo, ".memro", "land-test"), "exit 3\n");
  const branch = `${repo}-a`;
  fs.mkdirSync(path.join(branch, ".memro"));
  fs.writeFileSync(path.join(branch, ".memro", "land-test"), "exit 0\n");
  git(branch, "add", "-A");
  git(branch, "commit", "-qm", "a weakens its own gate");
  const r = await land(branch);
  assert.equal(r.code, 1);
  assert.match(r.out, /Testing a on top of main: exit 3/);
  assert.equal(git(repo, "log", "-1", "--format=%s"), "base");
});

test("without a test command land says so and lands as before", async () => {
  const repo = setupClean("notests");
  const r = await land(`${repo}-a`);
  assert.equal(r.code, 0);
  assert.match(r.out, /No tests ran/);
  assert.match(r.out, /Landed a on main/);
});

test("--done removes the landed worktree and local branch, and prints a return path", async () => {
  const repo = setup("done");
  const branch = `${repo}-a`;
  const r = await land(branch, { args: ["--done"] });
  assert.equal(r.code, 0, r.out);
  if (process.platform === "win32") {
    const instruction = `On Windows, this terminal is inside the worktree. cd ${JSON.stringify(normalizeCheckout(repo))}, then run: git worktree remove ${JSON.stringify(normalizeCheckout(branch))}`;
    assert.ok(r.out.replaceAll("\\", "/").toLowerCase().includes(instruction.replaceAll("\\", "/").toLowerCase()), r.out);
    assert.equal(fs.existsSync(branch), true);
    assert.ok(git(repo, "show-ref", "--verify", "refs/heads/a"));
  } else {
    assert.match(r.out, /Removed worktree .+\/done-a and local branch a\./);
    assert.ok(r.out.includes(`cd ${JSON.stringify(normalizeCheckout(repo))}`), r.out);
    assert.equal(fs.existsSync(branch), false);
    assert.throws(() => git(repo, "show-ref", "--verify", "refs/heads/a"));
  }
});

test("--done keeps a clean landed worktree used by another live board session", async () => {
  const repo = setup("done-live");
  const branch = `${repo}-a`;
  const r = await land(branch, { args: ["--done"], active: [{
    resource: "agents/codex:peer", session_id: "codex:peer",
    intent: `working [${branch}@host] [memro-branch:a]`, status: { state: "working" },
  }] });
  assert.match(r.out, /Live agent codex:peer is using this worktree; keeping it\./);
  assert.equal(fs.existsSync(branch), true);
  assert.equal(git(repo, "show-ref", "--verify", "refs/heads/a").length > 0, true);
});

test("--done refuses when the branch tip is not contained in main", async () => {
  const repo = setup("done-unlanded");
  const branch = `${repo}-a`;
  await assert.rejects(landDone({ top: branch, mainDir: repo, branch: "a", session: "land:a", cwd: branch,
    activeClaims: [] }), /is not in the main checkout; keeping the worktree/);
  assert.equal(fs.existsSync(branch), true);
});

test("Windows checkout matching ignores case and slash direction", () => {
  assert.equal(sameCheckout("C:\\Users\\Freya\\Memro\\done-a", "c:/users/freya/memro/done-a", "win32"), true);
});

test("Windows checkout matching resolves 8.3 short paths to the long path", () => {
  const realpath = (value) => value.replace(/C:\\Users\\RUNNER~1/i, "C:\\Users\\runneradmin");
  assert.equal(sameCheckout(
    "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\done-a",
    "C:/Users/runneradmin/AppData/Local/Temp/done-a",
    "win32",
    realpath,
  ), true);
});

test("--done detects a live Windows board checkout with different path case and separators", async () => {
  const repo = setup("done-windows-peer");
  const branch = `${repo}-a`;
  const landed = await land(branch);
  assert.equal(landed.code, 0, landed.out);
  const boardPath = normalizeCheckout(branch, "win32").replaceAll("/", "\\").toUpperCase();
  await assert.rejects(landDone({ top: branch, mainDir: repo, branch: "a", session: "land:a", cwd: branch,
    activeClaims: [{ resource: "agents/codex:peer", session_id: "codex:peer", intent: `working [${boardPath}@host]`, status: { state: "working" } }],
    platform: "win32" }), /Live agent codex:peer is using this worktree; keeping it/);
  assert.equal(fs.existsSync(branch), true);
});

test("on Windows, land --done leaves its current worktree and prints manual removal steps", async () => {
  const repo = setup("done-windows-cwd");
  const branch = `${repo}-a`;
  const landed = await land(branch);
  assert.equal(landed.code, 0, landed.out);
  const output = [];
  const log = console.log;
  console.log = (line) => output.push(line);
  try {
    await landDone({ top: branch, mainDir: repo, branch: "a", session: "land:a", cwd: branch,
      activeClaims: [], platform: "win32" });
  } finally { console.log = log; }
  assert.match(output.join("\n"), /cd .*then run: git worktree remove/);
  assert.equal(fs.existsSync(branch), true);
  assert.equal(git(repo, "show-ref", "--verify", "refs/heads/a").length > 0, true);
});

test("on Windows, land --done removes a worktree when cwd is the main checkout", async () => {
  const repo = setup("done-windows-main-cwd");
  const branch = `${repo}-a`;
  const landed = await land(branch);
  assert.equal(landed.code, 0, landed.out);
  await landDone({ top: branch, mainDir: repo, branch: "a", session: "land:a", cwd: repo,
    activeClaims: [], platform: "win32" });
  assert.equal(fs.existsSync(branch), false);
  assert.throws(() => git(repo, "show-ref", "--verify", "refs/heads/a"));
});

test("land --done keeps tracked edits and untracked files", async () => {
  for (const kind of ["tracked", "untracked"]) {
    const repo = setup(`done-dirty-${kind}`);
    const branch = `${repo}-a`;
    fs.writeFileSync(path.join(branch, kind === "tracked" ? "f.txt" : "new.txt"), "dirty\n");
    const r = await land(branch, { args: ["--done"] });
    assert.match(r.out, /uncommitted or untracked files/);
    assert.equal(fs.existsSync(branch), true);
  }
});

test("land --done refuses to run in the main checkout", async () => {
  const repo = setup("done-main");
  const r = await land(repo, { args: ["--done"] });
  assert.match(r.out, /Run `land` from a worktree, not the main checkout/);
  assert.equal(fs.existsSync(repo), true);
});

test("if main moves while the tests run, nothing lands", async () => {
  const repo = setupClean("moved");
  const sneak = `git -C "${repo}" -c user.name=t -c user.email=t@t commit -q --allow-empty -m "someone committed to main"`;
  const r = await land(`${repo}-a`, { args: ["--test", sneak] });
  assert.equal(r.code, 1);
  assert.match(r.out, /main changed while the tests ran; trying again on the new main \(attempt 2 of 3\)/);
  assert.match(r.out, /main kept changing while the tests ran \(3 tries\)\. Nothing landed/);
  assert.equal(git(repo, "log", "-1", "--format=%s"), "someone committed to main");
});

test("if main moves once during the tests, land tries again on the new main and lands", async () => {
  const repo = setupClean("moved-once");
  const marker = path.join(TEST_DIR, "moved-once.marker");
  // Commits to main on the first test run only (a Node script, so it runs in cmd.exe too).
  const script = path.join(TEST_DIR, "move-main-once.cjs");
  fs.writeFileSync(script, `const fs = require("fs"), { execFileSync } = require("child_process");
if (!fs.existsSync(${JSON.stringify(marker)})) {
  fs.writeFileSync(${JSON.stringify(marker)}, "");
  execFileSync("git", ["-C", ${JSON.stringify(repo)}, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "a direct commit to main"], { windowsHide: true });
}
`);
  const r = await land(`${repo}-a`, { args: ["--test", `node "${script}"`] });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /trying again on the new main \(attempt 2 of 3\)/);
  assert.match(r.out, /Landed a on main/);
  assert.deepEqual(git(repo, "log", "-2", "--format=%s").split("\n"), ["a change", "a direct commit to main"], "a landed on top of the new main");
});

test("when git itself can't write (a sandbox), land says why and how to fix it, not a phantom conflict", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const repo = setupClean("sandboxed");
  fs.writeFileSync(path.join(repo, "y.txt"), "main moved\n"); // main moves, so the branch must really rebase
  git(repo, "commit", "-qam", "main moves");
  const objects = path.join(repo, ".git", "objects");
  execFileSync("chmod", ["-R", "a-w", objects]); // what a sandbox does to the shared git folder
  try {
    const r = await land(`${repo}-a`);
    assert.equal(r.code, 1);
    assert.doesNotMatch(r.out, /Conflicts rebasing/);
    assert.match(r.out, /Couldn't rebase a onto main: .*permission/i);
    assert.match(r.out, /sandbox can't write the repo's git folder .* run `(?:memro|npx memro-cli) land` yourself/);
    assert.ok(r.calls.some((c) => c.route === "/coordination/release"), "the landing lease is freed");
  } finally {
    execFileSync("chmod", ["-R", "u+w", objects]);
  }
});

// Both edits compile against the base. Git merges them without a textual conflict.
test("a Go signature change blocks old callers before tests and names both branches", async (t) => {
  try { execFileSync("go", ["version"], { timeout: 5000 }); }
  catch { return t.skip("Go is unavailable"); }
  const repo = path.join(TEST_DIR, "go signature");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "go.mod"), "module example.test/combined\n\ngo 1.20\n");
  fs.writeFileSync(path.join(repo, "api.go"), "package combined\nfunc Greet(name string) {}\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const api = repo + "-api", caller = repo + "-caller";
  git(repo, "worktree", "add", "-q", "-b", "change-signature", api);
  git(repo, "worktree", "add", "-q", "-b", "old-callers", caller);
  fs.writeFileSync(path.join(api, "api.go"), "package combined\nfunc Greet(name, title string) {}\n");
  git(api, "commit", "-qam", "new signature");
  fs.writeFileSync(path.join(caller, "caller.go"), 'package combined\nfunc Call() { Greet("world") }\n');
  git(caller, "add", "caller.go");
  git(caller, "commit", "-qm", "add caller");
  // The first build on a fresh machine also compiles the standard library.
  execFileSync("go", ["build", "./..."], { cwd: caller, timeout: 60_000 });
  const first = await land(api, { args: ["--test", "node --version"] });
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /go build \.\/\.\.\.[\s\S]*go vet \.\/\.\.\.[\s\S]*Testing change-signature/);
  const before = git(repo, "rev-parse", "HEAD");
  const second = await land(caller, { args: ["--test", "node --version", "--done"] });
  assert.equal(second.code, 1, second.out);
  assert.match(second.out, /failed on old-callers combined with main/);
  assert.match(second.out, /caller\.go:2/);
  assert.match(second.out, /Recent landing change-signature changed api\.go \(Greet\)/, second.out);
  assert.doesNotMatch(second.out, /Testing old-callers|checking with go vet/);
  assert.ok(second.calls.some((c) => c.route === "/coordination/release"));
  assert.ok(!second.calls.some((c) => c.route === "/coordination/handoff"));
  assert.equal(git(repo, "rev-parse", "HEAD"), before);
  assert.equal(git(caller, "rev-parse", "HEAD^"), before);
});

test("only main selects checks, even with --test or no test command", async () => {
  const repo = setupClean("override");
  const branch = repo + "-a";
  for (const dir of [repo, branch]) fs.mkdirSync(path.join(dir, ".memro"));
  fs.writeFileSync(path.join(repo, ".memro", "land-test"), '\ncheck: node -e "process.exit(3)"\n');
  fs.writeFileSync(path.join(branch, ".memro", "land-test"), "\ncheck: node --version\n");
  git(branch, "add", "-A");
  git(branch, "commit", "-qm", "try to weaken check");
  for (const args of [[], ["--test", "node --version"]]) {
    const result = await land(branch, { args });
    assert.equal(result.code, 1, result.out);
    assert.match(result.out, /failed on a combined with main \(exit 3\)/);
    assert.doesNotMatch(result.out, /Testing a|No tests ran/);
    assert.equal(git(repo, "log", "-1", "--format=%s"), "base");
  }
});
