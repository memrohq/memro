// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolateGit } from "../test-support/git-env.js";
import { execFileSync } from "../src/child.js";
import { snapshotWorktree } from "../src/conflicts.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-snapshot-"));
isolateGit(root);
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

function repo(name) {
  const cwd = path.join(root, name);
  fs.mkdirSync(path.join(cwd, "sub"), { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const write = (file, text) => fs.writeFileSync(path.join(cwd, file), text);
  git("init", "-q");
  for (const file of ["edited", "staged", "deleted", "sub/same"]) write(file, "old\n");
  write(".gitignore", "ignored\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  return { cwd, git, write };
}

test("a snapshot holds all work and never touches the real index", async () => {
  const { cwd, git, write } = repo("work");
  write("edited", "new\n");
  write("staged", "new\n");
  git("add", "staged");
  write("untracked", "new\n");
  write("ignored", "secret\n");
  fs.rmSync(path.join(cwd, "deleted"));
  const index = fs.readFileSync(path.join(cwd, ".git", "index"));
  // Another Git command holds the index, or left its lock behind.
  fs.writeFileSync(path.join(cwd, ".git", "index.lock"), "");
  for (const from of [cwd, path.join(cwd, "sub")]) {
    const { ref, owned } = await snapshotWorktree(from);
    assert.equal(owned, true);
    assert.deepEqual(git("ls-tree", "-r", "--name-only", ref).split("\n"), [".gitignore", "edited", "staged", "sub/same", "untracked"]);
    for (const file of ["edited", "staged", "untracked"]) assert.equal(git("show", `${ref}:${file}`), "new");
    assert.equal(git("rev-parse", ref + "^"), git("rev-parse", "HEAD"));
  }
  assert.deepEqual(fs.readFileSync(path.join(cwd, ".git", "index")), index);
  assert.deepEqual(fs.readdirSync(path.join(cwd, ".git")).filter((name) => name.startsWith("index")).sort(), ["index", "index.lock"]);
});

test("a clean checkout is its own commit", async () => {
  const { cwd, git } = repo("clean");
  assert.deepEqual(await snapshotWorktree(cwd), { ref: git("rev-parse", "HEAD"), owned: false });
});

test("a snapshot stopped at its deadline leaves nothing behind", async () => {
  const { cwd, write } = repo("late");
  write("edited", "new\n");
  await assert.rejects(snapshotWorktree(cwd, Date.now() - 1));
  assert.deepEqual(fs.readdirSync(path.join(cwd, ".git")).filter((name) => name.startsWith("index")), ["index"]);
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(`memro-conflict-index-${process.pid}-`)), []);
});

test("a failing git add removes its private index and lock", async () => {
  const { cwd, git, write } = repo("failed-add");
  const index = fs.readFileSync(path.join(cwd, ".git", "index"));
  write(".gitattributes", "edited filter=reject\n");
  git("config", "filter.reject.required", "true");
  write("edited", "needs a missing clean filter\n");
  await assert.rejects(snapshotWorktree(cwd), { gitOperation: "add -A --" });
  assert.deepEqual(fs.readFileSync(path.join(cwd, ".git", "index")), index);
  assert.deepEqual(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith(`memro-conflict-index-${process.pid}-`)), []);
});
