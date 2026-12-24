// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "../src/child.js";
import { main, taskListText, taskOverlapCommand } from "../src/cli.js";
import { repoIdentity } from "../src/hook.js";
import { taskCommand } from "../src/tasks.js";

test("task new defaults the repo identity, normalizes paths, and posts a new task", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memro-task-overlap-new-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", "https://github.com/memrohq/memro.git"], { cwd: dir });
  let request;
  const output = [];
  await taskOverlapCommand(["new", "Board freshness", "--brief", "Keep the board current", "--paths", "./cli\\src\\status.js,cli/src2,server/", "--assignee", "codex-win"], {
    api: "https://memro.test", key: "fake", cwd: dir,
    fetchImpl: async (url, init) => {
      request = { url, init, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ id: "task-1", state: "queued" }), { status: 201 });
    },
    out: (value) => output.push(value),
  });
  assert.equal(request.url, "https://memro.test/coordination/tasks");
  assert.equal(request.body.repo, repoIdentity(dir));
  assert.equal(request.body.title, "Board freshness");
  assert.equal(request.body.brief, "Keep the board current");
  assert.deepEqual(request.body.paths, ["cli/src/status.js", "cli/src2", "server"]);
  assert.equal(request.body.assignee, "codex-win");
  assert.equal("allow_duplicate" in request.body, false);
  assert.deepEqual(output, ["Created task task-1: Board freshness"]);
});

test("task check posts to overlaps and prints each overlap in plain English", async () => {
  let request;
  const output = [];
  const overlap = { kind: "agent", id: "codex-win", title: "Board freshness", machine: "Windows", branch: "fix/board", reason: "paths", shared_paths: ["cli/src/status.js"] };
  await taskOverlapCommand(["check", "Board freshness", "--repo", "memro", "--paths", "./memro/cli/src/status.js"], {
    api: "https://memro.test", key: "fake",
    fetchImpl: async (url, init) => {
      request = { url, init, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ overlaps: [overlap] }), { status: 200 });
    },
    out: (value) => output.push(value),
  });
  assert.equal(request.url, "https://memro.test/coordination/tasks/overlaps");
  assert.deepEqual(request.body, { repo: "memro", title: "Board freshness", paths: ["cli/src/status.js"] });
  assert.deepEqual(output, ["codex-win on Windows (branch fix/board) is already doing 'Board freshness' — shares cli/src/status.js"]);
});

test("task check with no overlaps exits successfully and says so", async () => {
  const output = [];
  const result = await taskOverlapCommand(["check", "A separate task", "--repo", "memro", "--paths", "cli/src/status.js"], {
    api: "https://memro.test", key: "fake",
    fetchImpl: async () => new Response(JSON.stringify({ overlaps: [] }), { status: 200 }),
    out: (value) => output.push(value),
  });
  assert.deepEqual(result.overlaps, []);
  assert.deepEqual(output, ["No overlapping work found."]);
});

test("task new reports 409 overlaps and tells the user how to override", async () => {
  const output = [];
  const overlap = { kind: "task", id: "task-7", title: "Board freshness", machine: null, branch: null, reason: "title", shared_paths: [] };
  await assert.rejects(taskOverlapCommand(["new", "Board freshness", "--brief", "Refresh the board", "--paths", "cli/src/status.js", "--repo", "memro"], {
    api: "https://memro.test", key: "fake",
    fetchImpl: async () => new Response(JSON.stringify({ error: "possible duplicate work", overlaps: [overlap] }), { status: 409 }),
    out: (value) => output.push(value),
  }), /rerun with --anyway if this is really separate work/i);
  assert.deepEqual(output, ["task-7 is already doing 'Board freshness' — similar title"]);
});

test("task new can assign a machine and leaves omitted assignments unassigned", async () => {
  const requests = [];
  const fetchImpl = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: `task-${requests.length}`, title: "New task" }), { status: 201 });
  };
  const deps = { api: "https://memro.test", key: "fake", fetchImpl, out: () => {} };
  await taskOverlapCommand(["new", "New task", "--brief", "Keep it unassigned", "--paths", "cli/src/tasks.js", "--repo", "memro"], deps);
  await taskOverlapCommand(["new", "New task", "--brief", "Assign it", "--paths", "cli/src/tasks.js", "--repo", "memro", "--assignee", "codex:window-1", "--machine", "Windows"], deps);
  assert.equal(Object.hasOwn(requests[0], "assignee"), false);
  assert.equal(Object.hasOwn(requests[0], "machine"), false);
  assert.equal(requests[1].assignee, "codex:window-1");
  assert.equal(requests[1].machine, "Windows");
});

test("task new --anyway sends allow_duplicate true", async () => {
  let body;
  const output = [];
  const overlap = { kind: "agent", id: "codex-win", title: "Board freshness", machine: "Windows", branch: "fix/board", reason: "paths", shared_paths: ["cli/src/status.js"] };
  await taskOverlapCommand(["new", "Separate board cleanup", "--brief", "Different goal", "--paths", "cli/src/status.js", "--repo", "memro", "--anyway"], {
    api: "https://memro.test", key: "fake",
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body);
      return new Response(JSON.stringify({ id: "task-8", title: "Separate board cleanup", overlaps: [overlap] }), { status: 201 });
    },
    out: (value) => output.push(value),
  });
  assert.equal(body.allow_duplicate, true);
  assert.deepEqual(output, ["Created task task-8: Separate board cleanup\ncodex-win on Windows (branch fix/board) is already doing 'Board freshness' — shares cli/src/status.js"]);
});

test("task list text shows every task's paths, assignee and machine", () => {
  assert.equal(taskListText({ tasks: [{ id: "task-1", title: "Board freshness", paths: ["cli/src/status.js"], assignee: "codex-win", machine: "Windows" }] }),
    "Board freshness (task-1)\n  Paths: cli/src/status.js\n  Assignee: codex-win\n  Machine: Windows");
});

test("help lists task new and check", async () => {
  const lines = [];
  const log = console.log;
  console.log = (value) => lines.push(value);
  try { await main(["--help"]); } finally { console.log = log; }
  assert.match(lines.join("\n"), /task new .*--paths/);
  assert.match(lines.join("\n"), /task check .*--paths/);
  assert.match(lines.join("\n"), /task assign <id> <assignee>/);
});

test("task assign sends the assignment and optional machine via PUT", async () => {
  let request;
  const fetchImpl = async (url, init) => {
    request = { url, init, body: JSON.parse(init.body) };
    return new Response(JSON.stringify({ id: "task-1", assignee: "codex:window-2", machine: "Windows" }), { status: 200 });
  };
  await taskCommand(["assign", "task-1", "codex:window-2", "--machine", "Windows"], {
    api: "https://memro.test", key: "fake", fetchImpl, out: () => {},
  });
  assert.equal(request.url, "https://memro.test/coordination/tasks/task-1");
  assert.equal(request.init.method, "PUT");
  assert.deepEqual(request.body, { assignee: "codex:window-2", machine: "Windows" });
});

test("task add sends machine, reviewer, dependencies and a file brief", async (t) => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: "task-1", state: "queued" }), { status: 201 });
  };
  const fs = await import("node:fs/promises");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memro-task-test-"));
  const briefPath = path.join(dir, "brief.txt");
  await fs.writeFile(briefPath, "Implement the indexed search path.\n");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  await taskCommand([
    "add", "Indexed search", "--repo", "memro", "--base", "9fd998bb", "--brief", `@${briefPath}`,
    "--after", "parent-id", "--assign", "any:codex", "--review", "human",
    "--reviewer", "22222222-2222-4222-8222-222222222222", "--machine", "workspace:ws-123",
    "--test", "npm test", "--requires-repo", "memro", "--requires-can-commit",
  ], { api: "https://memro.test", key: "fake", fetchImpl, out: () => {} });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://memro.test/coordination/tasks");
  assert.equal(requests[0].body.title, "Indexed search");
  assert.equal(requests[0].body.repo, "memro");
  assert.equal(requests[0].body.base, "9fd998bb");
  assert.equal(requests[0].body.brief, "Implement the indexed search path.\n");
  assert.deepEqual(requests[0].body.after, ["parent-id"]);
  assert.equal(requests[0].body.assignee, "any:codex");
  assert.equal(requests[0].body.review, "human");
  assert.equal(requests[0].body.reviewer, "22222222-2222-4222-8222-222222222222");
  assert.equal(requests[0].body.machine, "workspace:ws-123");
  assert.equal(requests[0].body.test_command, "npm test");
  assert.deepEqual(requests[0].body.requires, { repos: ["memro"], can_commit: true, tool: "codex" });
});

test("task graph reads the dependency graph for a repo", async () => {
  let request;
  const fetchImpl = async (url, init) => {
    request = { url, init };
    return new Response(JSON.stringify({ nodes: [], edges: [] }), { status: 200 });
  };
  await taskCommand(["graph", "--repo", "memro"], { api: "https://memro.test", key: "fake", fetchImpl, out: () => {} });
  assert.equal(request.url, "https://memro.test/coordination/tasks/graph?repo=memro");
});

test("task add sends null test and capability requirements when omitted", async () => {
  let body;
  const fetchImpl = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response("{}", { status: 201 });
  };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "memro-task-base-test-"));
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "base"], { cwd: dir });
    await taskCommand(["add", "Small task", "--brief", "Do it"], { api: "https://memro.test", key: "fake", cwd: dir, fetchImpl, out: () => {} });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
  assert.equal(body.test_command, null);
  assert.equal(body.base, "main");
  assert.deepEqual(body.requires, { tool: null, repos: null, can_commit: null });
});

test("task answer and review actions use the contract endpoints", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === "GET") return new Response(JSON.stringify({ id: "t-1", attempt: { attempt_id: "att-current" } }), { status: 200 });
    return new Response("{}", { status: 200 });
  };
  const deps = { api: "https://memro.test", key: "agent-fake", humanToken: "human-session-fake", fetchImpl, out: () => {} };
  await taskCommand(["answer", "t-1", "Use", "the", "standard", "package"], deps);
  await taskCommand(["approve", "t-1", "looks", "good"], deps);
  await taskCommand(["changes", "t-1", "cover", "the", "failure", "case"], deps);
  await taskCommand(["recover", "t-1", "--action", "resume", "--attempt-id", "att-7", "--note", "rebooted"], deps);

  assert.deepEqual(requests.map(({ url }) => url), [
    "https://memro.test/coordination/tasks/t-1",
    "https://memro.test/coordination/tasks/t-1/answer",
    "https://memro.test/coordination/tasks/t-1",
    "https://memro.test/coordination/tasks/t-1/review",
    "https://memro.test/coordination/tasks/t-1",
    "https://memro.test/coordination/tasks/t-1/review",
    "https://memro.test/coordination/tasks/t-1/recover",
  ]);
  assert.deepEqual(requests.filter(({ body }) => body).map(({ body }) => body), [
    { answer: "Use the standard package", attempt_id: "att-current" },
    { decision: "approve", attempt_id: "att-current", note: "looks good" },
    { decision: "changes", attempt_id: "att-current", note: "cover the failure case" },
    { action: "resume", attempt_id: "att-7", note: "rebooted" },
  ]);
  assert.ok(requests.filter(({ body }) => body).every(({ init }) => init.headers.Authorization === "Bearer human-session-fake"));
});

test("task reviewer must be a human UUID and implies human review", async () => {
  let body;
  const fetchImpl = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response("{}", { status: 201 });
  };
  await taskCommand(["add", "Reviewable", "--brief", "Do it", "--base", "main", "--reviewer", "123e4567-e89b-42d3-a456-426614174000"], {
    api: "https://memro.test", key: "fake", cwd: "/tmp", fetchImpl, out: () => {},
  });
  assert.equal(body.review, "human");
  assert.equal(body.reviewer, "123e4567-e89b-42d3-a456-426614174000");
});

test("task reviewer rejects agent labels and non-UUID values", async () => {
  await assert.rejects(taskCommand(["add", "Reviewable", "--brief", "Do it", "--base", "main", "--reviewer", "codex:reviewer"], {
    api: "https://memro.test", key: "fake", cwd: "/tmp", fetchImpl: async () => new Response("{}"), out: () => {},
  }), /human user UUID/);
});
