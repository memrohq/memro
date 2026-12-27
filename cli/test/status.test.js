// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "../src/child.js";
import { changedRanges, changedRangesAsync, readState, setConflicts, stateFile } from "../src/status.js";
import { isolateGit } from "../test-support/git-env.js";

const GIT_TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "memro-status-git-"));
isolateGit(GIT_TEST_HOME);

test("setConflicts merges capped, content-free conflict details into local status", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-status-"));
  const previous = process.env.MEMRO_HOOKS_DIR;
  process.env.MEMRO_HOOKS_DIR = dir;
  try {
    fs.writeFileSync(stateFile("codex:one"), JSON.stringify({ state: "working", task: "goal", now: "editing" }));
    setConflicts("codex:one", [{ with: "claude:two", with_branch: "feature/x", with_checkout: "C:/work@pc", files: [{ path: "repo/src/a.go", lines: "5-9" }] }]);
    const state = readState("codex:one");
    assert.equal(state.state, "working");
    assert.equal(state.task, "goal");
    assert.equal(state.waiting_reason, "conflict");
    assert.deepEqual(state.conflicts[0].files, [{ path: "repo/src/a.go", lines: "5-9" }]);
    assert.ok(!JSON.stringify(state).includes("file contents"));
  } finally {
    if (previous === undefined) delete process.env.MEMRO_HOOKS_DIR; else process.env.MEMRO_HOOKS_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a nested hook reports untracked files across the checkout with repo-relative paths", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro nested "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const previous = process.env.MEMRO_HOOKS_DIR;
  process.env.MEMRO_HOOKS_DIR = home;
  t.after(() => {
    if (previous === undefined) delete process.env.MEMRO_HOOKS_DIR;
    else process.env.MEMRO_HOOKS_DIR = previous;
  });
  const root = path.join(home, "checkout");
  const dir = path.join(root, "Client Code");
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore", windowsHide: true });
  git("init", "-b", "main");
  git("remote", "add", "origin", "https://example.test/org/repo.git");
  git("commit", "--allow-empty", "-m", "base");
  fs.writeFileSync(path.join(root, "common.txt"), "root");
  fs.writeFileSync(path.join(dir, "common.txt"), "one\r\ntwo");
  fs.writeFileSync(path.join(dir, "caf\u00e9.txt"), "new");
  const expected = [
    { path: "repo/Client Code/caf\u00e9.txt", lines: ["1-1"] },
    { path: "repo/Client Code/common.txt", lines: ["1-2"] },
    { path: "repo/common.txt", lines: ["1-1"] },
  ];
  const cwd = process.platform === "win32" ? dir.replace(/^[A-Z]:/, (s) => s.toLowerCase()) : dir;
  assert.deepEqual(changedRanges(cwd), expected);
  assert.deepEqual(await changedRangesAsync(cwd), expected);
});

test("changedRanges reports changed paths and line spans without diff contents", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-ranges-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  try {
    git("init", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    fs.writeFileSync(path.join(dir, "file.txt"), "one\ntwo\nthree\n");
    git("add", "file.txt"); git("commit", "-m", "base");
    git("branch", "feature"); git("checkout", "feature");
    git("config", "branch.feature.memro.base", "main");
    fs.writeFileSync(path.join(dir, "file.txt"), "one\nchanged secretless\nthree\nfour\n");
    const ranges = changedRanges(dir);
    assert.equal(ranges.length, 1);
    assert.equal(ranges[0].path.endsWith("/file.txt"), true);
    assert.ok(ranges[0].lines.length > 0);
    assert.equal(JSON.stringify(ranges).includes("changed secretless"), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("changedRanges excludes edits inherited from a stacked parent branch in sync and async paths", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-stacked-ranges-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  try {
    git("init", "-b", "main"); git("config", "user.email", "test@example.com"); git("config", "user.name", "Test");
    fs.writeFileSync(path.join(dir, "shared.txt"), "main\n"); fs.writeFileSync(path.join(dir, "child.txt"), "base\n");
    git("add", "."); git("commit", "-m", "main");
    git("checkout", "-b", "parent"); fs.writeFileSync(path.join(dir, "shared.txt"), "parent edit\n"); git("commit", "-am", "parent edit");
    git("checkout", "-b", "child"); git("config", "branch.child.memro.base", "parent");
    fs.writeFileSync(path.join(dir, "child.txt"), "child edit\n"); git("commit", "-am", "child edit");
    const ranges = changedRanges(dir);
    assert.deepEqual(await changedRangesAsync(dir), ranges);
    assert.equal(ranges.length, 1);
    assert.match(ranges[0].path, /child\.txt$/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("unpushed commits on the default branch itself are still its changes", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro main ahead "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("remote", "add", "origin", "https://example.test/org/repo.git");
  git("commit", "--allow-empty", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  fs.writeFileSync(path.join(dir, "ahead.txt"), "ahead\n");
  git("add", "."); git("commit", "-m", "not pushed yet");
  assert.deepEqual(changedRanges(dir), [{ path: "repo/ahead.txt", lines: ["1-1"] }]);
  assert.deepEqual(await changedRangesAsync(dir), changedRanges(dir));
});

test("a linked worktree tracking the default branch excludes history missing from the primary checkout", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro base "));
  const primary = path.join(root, "primary");
  const linked = path.join(root, "Windows Agent");
  const git = (...args) => execFileSync("git", args, { cwd: primary, stdio: "ignore" });
  fs.mkdirSync(primary);
  try {
    git("init", "-b", "old-fix");
    git("remote", "add", "origin", "https://example.test/org/repo.git");
    git("commit", "--allow-empty", "-m", "old checkout");
    git("switch", "-c", "main");
    fs.writeFileSync(path.join(primary, "inherited.txt"), "upstream\n");
    git("add", "."); git("commit", "-m", "upstream");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("remote", "set-head", "origin", "main");
    git("switch", "old-fix");
    git("worktree", "add", "-b", "topic", linked, "origin/main");
    fs.writeFileSync(path.join(linked, "probe.txt"), "probe");
    const cwd = process.platform === "win32" ? linked.replace(/^[A-Z]:/, (s) => s.toLowerCase()) : linked;
    const expected = [{ path: "repo/probe.txt", lines: ["1-1"] }];
    assert.deepEqual(changedRanges(cwd), expected);
    assert.deepEqual(await changedRangesAsync(cwd), expected);

    // Once topic tracks its own pushed tip, its commits still belong on the board.
    git("-C", linked, "add", "probe.txt");
    git("-C", linked, "commit", "-m", "topic change");
    git("update-ref", "refs/remotes/origin/topic", "topic");
    git("-C", linked, "branch", "--set-upstream-to=origin/topic");
    // Only them: the old branch in the primary checkout is not topic's base.
    assert.deepEqual(changedRanges(cwd), expected);
    assert.deepEqual(await changedRangesAsync(cwd), expected);

    // A branch cut from the primary checkout's own branch still starts there.
    git("commit", "--allow-empty", "-m", "newer work on old-fix");
    fs.writeFileSync(path.join(primary, "parent.txt"), "parent\n");
    git("add", "."); git("commit", "-m", "parent work");
    const child = path.join(root, "child");
    git("worktree", "add", "-b", "child", child);
    fs.writeFileSync(path.join(child, "child.txt"), "child");
    const childRanges = [{ path: "repo/child.txt", lines: ["1-1"] }];
    const waitForRanges = async (readRanges) => {
      let actual;
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        actual = await readRanges();
        if (JSON.stringify(actual) === JSON.stringify(childRanges)) return actual;
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.deepEqual(actual, childRanges, "Git change detection eventually reports the child worktree only");
      return actual;
    };
    await waitForRanges(() => changedRanges(child));
    await waitForRanges(() => changedRangesAsync(child));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
