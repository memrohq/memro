import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { taskCommand } from "../src/tasks.js";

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
    "--after", "parent-id", "--assign", "any:codex", "--review", "agent",
    "--reviewer", "codex:reviewer", "--machine", "workspace:ws-123",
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
  assert.equal(requests[0].body.review, "agent");
  assert.equal(requests[0].body.reviewer, "codex:reviewer");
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
    requests.push({ url, init, body: JSON.parse(init.body) });
    return new Response("{}", { status: 200 });
  };
  const deps = { api: "https://memro.test", key: "agent-fake", humanToken: "human-session-fake", fetchImpl, out: () => {} };
  await taskCommand(["answer", "t-1", "Use", "the", "standard", "package"], deps);
  await taskCommand(["approve", "t-1", "looks", "good"], deps);
  await taskCommand(["changes", "t-1", "cover", "the", "failure", "case"], deps);
  await taskCommand(["recover", "t-1", "--action", "resume", "--attempt-id", "att-7", "--note", "rebooted"], deps);

  assert.deepEqual(requests.map(({ url }) => url), [
    "https://memro.test/coordination/tasks/t-1/answer",
    "https://memro.test/coordination/tasks/t-1/review",
    "https://memro.test/coordination/tasks/t-1/review",
    "https://memro.test/coordination/tasks/t-1/recover",
  ]);
  assert.deepEqual(requests.map(({ body }) => body), [
    { answer: "Use the standard package" },
    { decision: "approve", note: "looks good" },
    { decision: "changes", note: "cover the failure case" },
    { action: "resume", attempt_id: "att-7", note: "rebooted" },
  ]);
  assert.ok(requests.slice(0).every(({ init }) => init.headers.Authorization === "Bearer human-session-fake"));
});
