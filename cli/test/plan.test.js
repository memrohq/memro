import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { decodePlan, encodePlan, firstPlanPrompt, normalizePlanPaths, planLeaseIdentity, planOverlaps, planPrompt, planRepoKey, pathsOverlap } from "../src/plan.js";

test("normalizes planned directories and files, rejects paths outside the repo", () => {
  const root = path.resolve(os.tmpdir(), "repo");
  assert.deepEqual(normalizePlanPaths(["./cli/src/", path.join(root, "server/internal/api"), "../secrets", "cli/src"], root), [
    "cli/src", "server/internal/api",
  ]);
  assert.ok(pathsOverlap("cli/src", "cli/src/hook.js"));
  assert.ok(pathsOverlap("server/internal", "server/internal/api"));
  assert.ok(!pathsOverlap("cli/src", "cli/src2"));
});

test("plan payloads carry only declared paths and branch/worktree identity", () => {
  const value = encodePlan({ paths: ["cli/src", "docs/"], branch: "feat/add-plan", checkout: "/tmp/repo@host", task: "secret task text" });
  const decoded = decodePlan(value);
  assert.deepEqual(decoded.paths, ["cli/src", "docs"]);
  assert.equal(decoded.branch, "feat/add-plan");
  assert.equal(decoded.checkout, "/tmp/repo@host");
  assert.doesNotMatch(value, /secret task text/);
  assert.deepEqual(planLeaseIdentity("repo-hash", "feat/a", "/tmp/a@host"), planLeaseIdentity("repo-hash", "feat/a", "/tmp/a@host"));
  assert.notEqual(planLeaseIdentity("repo-hash", "feat/a", "/tmp/a@host").resource, planLeaseIdentity("repo-hash", "feat/b", "/tmp/a@host").resource);
});

test("plans share a remote repo key across checkout paths and use a local common-dir key without a remote", () => {
  const repo = path.resolve(os.tmpdir(), `plan-repo-${process.pid}`);
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:MemroHQ/Memro.git"], { cwd: repo });
  const remoteKey = planRepoKey("", repo);
  assert.equal(remoteKey, planRepoKey("", repo));
  execFileSync("git", ["remote", "remove", "origin"], { cwd: repo });
  assert.match(planRepoKey("", repo), /^local-/);
  fs.rmSync(repo, { recursive: true, force: true });
});

test("plan reports directory overlaps with other plans and current edits", () => {
  const claims = [
    { resource: "plans/repo/a", session_id: "plan:other", intent: encodePlan({ paths: ["cli/src/hook.js"], branch: "feature/hook", checkout: "/w/hook@host" }) },
    { resource: "repo/server/internal/api/coordination.go", session_id: "codex:editing", reason: "editing" },
    { resource: "agents/me", session_id: "codex:me", reason: "working" },
    { resource: "other-repo/cli/src/main.js", session_id: "claude:elsewhere", reason: "editing" },
  ];
  const overlaps = planOverlaps({ paths: ["cli/src", "server/internal"], claims, session: "codex:me", repo: "repo" });
  assert.deepEqual(overlaps.map((x) => x.session), ["plan:other", "codex:editing"]);
  assert.equal(overlaps[0].branch, "feature/hook");
  assert.equal(overlaps[0].overlaps[0].with_path, "cli/src/hook.js");
  const prompt = planPrompt({ paths: ["cli/src", "server/internal"], claims, session: "codex:me", repo: "repo" });
  assert.match(prompt, /memro-cli plan <paths/);
  assert.match(prompt, /feature\/hook/);
  assert.match(prompt, /server\/internal overlaps server\/internal\/api\/coordination.go/);
  assert.doesNotMatch(prompt, /other-repo/);
});

test("plan request is shown once per task and returns for a new task", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-plan-test-"));
  assert.equal(firstPlanPrompt("codex:one", "First task", { home }), true);
  assert.equal(firstPlanPrompt("codex:one", "First task", { home }), false);
  assert.equal(firstPlanPrompt("codex:one", "Second task", { home }), true);
  assert.equal(firstPlanPrompt("", "First task", { home }), false);
  fs.rmSync(home, { recursive: true, force: true });
});
