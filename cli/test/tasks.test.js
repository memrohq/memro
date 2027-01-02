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
import { syncTaskPRs, taskCommand } from "../src/tasks.js";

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
    "1 task\nBoard freshness (task-1)\n  Paths: cli/src/status.js\n  Assignee: codex-win\n  Machine: Windows");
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

const PR = "https://github.com/memrohq/memro/pull/324";
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status });

test("task sync completes merged-PR tasks, cancels closed ones and leaves the rest", async () => {
  const finishes = [];
  const tasks = [
    { id: "t-merged", title: "Merged work", state: "ready", result: { pr_url: PR } },
    { id: "t-closed", title: "Closed work", state: "queued", result: { pr_url: PR.replace("324", "325") } },
    { id: "t-open", title: "Open PR", state: "ready", result: { pr_url: PR.replace("324", "326") } },
    { id: "t-nolink", title: "No PR", state: "ready", result: null },
    { id: "t-running", title: "Dispatcher run", state: "running", result: { pr_url: PR.replace("324", "327") } },
  ];
  const states = { [PR]: { state: "MERGED", commit: "b0ec44ed6" }, [PR.replace("324", "325")]: { state: "CLOSED", commit: "" }, [PR.replace("324", "326")]: { state: "OPEN", commit: "" } };
  const looked = [];
  const finished = await syncTaskPRs({
    api: "https://memro.test", key: "fake", repo: "memro",
    prState: (url) => { looked.push(url); return states[url] || null; },
    fetchImpl: async (url, init = {}) => {
      if (!init.method) {
        assert.equal(url, "https://memro.test/coordination/tasks?repo=memro");
        return jsonResponse({ tasks });
      }
      finishes.push({ url, body: JSON.parse(init.body) });
      return jsonResponse({ ok: true });
    },
  });
  assert.deepEqual(finishes, [
    { url: "https://memro.test/coordination/tasks/t-merged/finish", body: { state: "completed", pr_url: PR, merge_commit: "b0ec44ed6" } },
    { url: "https://memro.test/coordination/tasks/t-closed/finish", body: { state: "cancelled", pr_url: PR.replace("324", "325"), note: "PR closed without merging" } },
  ]);
  assert.deepEqual(finished.map((t) => [t.id, t.state]), [["t-merged", "completed"], ["t-closed", "cancelled"]]);
  assert.equal(looked.includes(PR.replace("324", "327")), false, "tasks a dispatcher worker holds are not looked up");
});

test("task check finishes merged-PR tasks before asking for overlaps", async () => {
  const calls = [];
  const output = [];
  await taskOverlapCommand(["check", "Finish tasks", "--repo", "memro", "--paths", "server/internal/store/tasks.go"], {
    api: "https://memro.test", key: "fake",
    prState: () => ({ state: "MERGED", commit: "abc1234" }),
    fetchImpl: async (url, init = {}) => {
      calls.push(`${init.method || "GET"} ${url.replace("https://memro.test", "")}`);
      if (!init.method) return jsonResponse({ tasks: [{ id: "t1", title: "Old work", state: "ready", result: { pr_url: PR } }] });
      if (url.endsWith("/finish")) return jsonResponse({ ok: true });
      return jsonResponse({ overlaps: [] });
    },
    out: (value) => output.push(value),
  });
  assert.deepEqual(calls, ["GET /coordination/tasks?repo=memro", "POST /coordination/tasks/t1/finish", "POST /coordination/tasks/overlaps"]);
  assert.equal(output[0], "Completed t1: Old work (its PR merged)");
});

test("task new --pr links the PR after creating the task, and rejects other URLs", async () => {
  const calls = [];
  await taskOverlapCommand(["new", "Linked work", "--repo", "memro", "--brief", "b", "--paths", "cli/src", "--pr", PR], {
    api: "https://memro.test", key: "fake", prState: () => null,
    fetchImpl: async (url, init = {}) => {
      calls.push({ method: init.method || "GET", url: url.replace("https://memro.test", ""), body: init.body ? JSON.parse(init.body) : null });
      if (!init.method) return jsonResponse({ tasks: [] });
      if (init.method === "PUT") return jsonResponse({ id: "t9" });
      return jsonResponse({ id: "t9", title: "Linked work" }, 201);
    },
    out: () => {},
  });
  assert.deepEqual(calls.slice(-1)[0], { method: "PUT", url: "/coordination/tasks/t9", body: { pr_url: PR } });
  await assert.rejects(taskOverlapCommand(["new", "x", "--repo", "memro", "--brief", "b", "--paths", "cli", "--pr", "https://example.com/pull/1"], { api: "https://memro.test", key: "fake" }), /GitHub pull request URL/);
});

test("task done and task link call the finish and update endpoints", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ method: init.method, url: url.replace("https://memro.test", ""), body: JSON.parse(init.body) }); return jsonResponse(url.endsWith("/working-memory/finish") ? { promoted: 0 } : { ok: true }); };
  const opts = { api: "https://memro.test", key: "fake", fetchImpl, out: () => {} };
  await taskCommand(["done", "t1", "--pr", PR, "--commit", "abc1234"], opts);
  await taskCommand(["done", "t2", "--cancel", "--note", "superseded"], opts);
  await taskCommand(["link", "t3", PR], opts);
  assert.deepEqual(calls, [
    { method: "POST", url: "/coordination/tasks/t1/finish", body: { state: "completed", pr_url: PR, merge_commit: "abc1234" } },
    { method: "POST", url: "/coordination/tasks/t2/finish", body: { state: "cancelled", note: "superseded" } },
    { method: "PUT", url: "/coordination/tasks/t3", body: { pr_url: PR } },
  ]);
  await assert.rejects(taskCommand(["link", "t3", "not-a-pr"], opts), /Usage: memro task link/);
  calls.length = 0;
  await taskCommand(["done", "tsk_abc"], { ...opts, project: "github.com/acme/shop" });
  assert.deepEqual(calls.map((c) => c.url), ["/coordination/tasks/tsk_abc/finish", "/coordination/working-memory/finish"]);
  assert.deepEqual(calls[1].body, { key: "tsk_abc", project_id: "github.com/acme/shop" });
});

test("task commands name the agent's session; an agent can request changes but not approve (#492)", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    if (init.method === "GET") return new Response(JSON.stringify({ id: "t-1", attempt: { attempt_id: "att-1" } }), { status: 200 });
    return new Response("{}", { status: 200 });
  };
  const deps = { api: "https://memro.test", key: "agent-fake", humanToken: "", session: "claude-code:lead", fetchImpl, out: () => {} };
  await taskCommand(["changes", "t-1", "rank", "by", "repo"], deps);
  assert.ok(requests.every(({ init }) => init.headers.Authorization === "Bearer agent-fake" && init.headers["X-Session-Id"] === "claude-code:lead"));
  await assert.rejects(taskCommand(["approve", "t-1"], deps), /signed in as yourself/);
});

test("task add passes the requested base and test command through the CLI parser", async () => {
  const { parseArgs } = await import("../src/cli.js");
  const args = ["add", "Rank recall", "--brief", "Prefer this project", "--base", "release", "--test", "npm test"];
  const opts = parseArgs(["task", ...args, "--from", "codex:abcd1234"]);
  assert.deepEqual(opts.args, args);
  assert.equal(opts.from, "codex:abcd1234");
  const land = parseArgs(["land", "--base", "release", "--test", "npm test"]);
  assert.equal(land.base, "release");
  assert.equal(land.test, "npm test");
});

test("task done reports lost decision saves without losing or repeating the task result", async () => {
  for (const status of [0, 200, 403, 429, 503, 404]) {
    const calls = [], warnings = [], output = [];
    const task = { id: "tsk_abc", state: "completed" };
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url.endsWith("/tasks/tsk_abc/finish")) return jsonResponse(task);
      if (!status) throw new Error("private transport detail");
      return new Response("private server detail", { status });
    };
    const result = await taskCommand(["done", task.id], { api: "https://memro.test", key: "fake", fetchImpl,
      out: value => output.push(value), warn: value => warnings.push(value) });
    assert.deepEqual(result, task);
    assert.deepEqual(output, [task]);
    assert.equal(calls.length, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /memro task retry-decisions tsk_abc/);
    assert.doesNotMatch(warnings[0], /private/);
  }
});

test("task done stays quiet without working memory and a retry never repeats completion", async () => {
  const calls = [], warnings = [];
  let state = "completed", missing = true;
  const opts = { api: "https://memro.test", key: "fake", project: "github.com/acme/shop", out() {},
    warn: message => warnings.push(message), fetchImpl: async (url, init) => {
      calls.push([init.method, new URL(url).pathname, init.body && JSON.parse(init.body)]);
      if (!url.endsWith("/working-memory/finish")) return jsonResponse({ id: "tsk_abc", state });
      return missing ? new Response("No working memory for that key", { status: 404 }) : jsonResponse({ promoted: 1 });
    } };
  await taskCommand(["done", "tsk_abc"], opts);
  assert.deepEqual(warnings, []);
  const retry = ["retry-decisions", "tsk_abc"];
  await assert.rejects(taskCommand(retry, opts), /working memory/i);
  missing = false;
  calls.length = 0;
  await taskCommand(retry, opts);
  assert.deepEqual(calls, [
    ["GET", "/coordination/tasks/tsk_abc", undefined],
    ["POST", "/coordination/working-memory/finish", { key: "tsk_abc", project_id: opts.project }],
  ]);
  state = "running";
  calls.length = 0;
  await assert.rejects(taskCommand(retry, opts), /finished task/);
  assert.equal(calls.length, 1);
  await assert.rejects(taskCommand([...retry, "--cancel"], opts), /Usage/);
  assert.equal(calls.length, 1);
});

test("only a confirmed ready named assignment nudges a verified idle pane", async () => {
  const { wakeAssigned } = await import("../src/cli.js");
  const { sessionOf } = await import("../src/hook.js");
  const uuid = "01a24732-f3cc-7442-9e6d-699c4e44c5c0";
  const to = sessionOf({session_id:uuid},"codex");
  const machine = os.hostname();
  const task = { id:"tsk_test", state:"ready", assignee:to, title:"private-canary" };
  const status = { session_id:to, reason:"idle [herdr main w4:p4@"+machine+"]",
    status:{ state:"idle",machine,workspace:{kind:"herdr",id:"w4:p4",verified:true} } };
  const prompts = [];
  let live = "idle";
  const run = (bin,args) => {
    if (args.at(-1) === "list") return JSON.stringify({result:{type:"agent_list",agents:[
      { agent:"codex",agent_session:{value:uuid},pane_id:"w4:p4",agent_status:live },
    ]}});
    prompts.push(args);
  };
  const notify = value => wakeAssigned(value,{ lookup:async()=>status,run,has:()=>true });
  const issue = (args,value,callback=notify) => taskCommand(args,{api:"https://example.invalid",key:"test",
    fetchImpl:async()=>Response.json(value),out:()=>{},warn:()=>{},onAssigned:callback});
  await issue(["add","private-canary","--repo","demo","--base","main","--brief","secret","--assign",to],task);
  assert.equal(prompts.length,1);
  assert.match(prompts[0].at(-1),/assigned task/i);
  assert.doesNotMatch(prompts[0].at(-1),/private-canary|secret/);
  const args = ["assign", task.id, to];
  await issue(args,task);
  assert.equal(prompts.length,2);
  for (const patch of [{state:"queued"},{assignee:"any:codex"},{machine:"wrong"},{attempt:{id:"attempt"}}])
    await issue(args,{...task,...patch});
  live = "working";
  await issue(args,task);
  live = undefined;
  await issue(args,task);
  assert.equal(prompts.length,2);
  assert.deepEqual(await issue(args,task,async()=>{throw Error("offline");}),task);
});

test("task add sends scoped paths, an owner, dependencies and a review together", async () => {
  const owner = "person:22222222-2222-4222-8222-222222222222";
  const requests = [];
  await taskCommand(["add", "Verify credentials", "--paths", "./shop/auth\\password.ts,auth/password.ts",
    "--repo", "shop", "--brief", "Reject a wrong password", "--paths", "tests/password/",
    "--assign", owner, "--after", "tsk_contract", "--review", "human"], {
    api: "https://memro.test", key: "fake", out: () => {},
    fetchImpl: async (url, init) => {
      requests.push(JSON.parse(init.body));
      return Response.json({ id: "tsk_verify", assignee: owner, state: "queued" });
    },
  });
  assert.equal(requests.length, 1);
  const [body] = requests;
  assert.deepEqual(body.paths, ["auth/password.ts", "tests/password"]);
  assert.equal(body.assignee, owner);
  assert.equal(body.review, "human");
  assert.deepEqual(body.after, ["tsk_contract"]);
  assert.equal(body.allow_duplicate, undefined);
});

test("task add identifies the overlapping ticket without retrying or waking a worker", async () => {
  let calls = 0, wakes = 0;
  await assert.rejects(taskCommand(["add", "Sign-in view", "--repo", "shop", "--paths", "web/login",
    "--brief", "Build the form", "--assign", "codex:worker", "--base", "main"], {
    api: "https://memro.test", key: "fake", onAssigned: () => wakes++,
    fetchImpl: async () => {
      calls++;
      return Response.json({ error: "possible duplicate work", overlaps: [
        { kind: "task", id: "tsk_ui", title: "\x1b[32mLogin\x1b[0m\nform", shared_paths: ["web/login"] },
      ] }, { status: 409 });
    },
  }), /tsk_ui.*Login form.*web\/login/);
  assert.equal(calls, 1);
  assert.equal(wakes, 0);
});

test("task add rejects empty or outside paths before sending a ticket", async () => {
  for (const path of [", ,", "/private/notes", "C:\\outside", "../outside", "src/../outside", "shop/.."]) {
    await assert.rejects(taskCommand(["add", "Login", "--repo", "shop", "--brief", "Form", "--paths", path], {
      api: "https://memro.test", key: "fake", fetchImpl: () => assert.fail("unexpected request"),
    }), /--paths needs/);
  }
});

test("task list orders active work, omits empty fields and counts hidden history", () => {
  const tasks = [
    { state: "completed", title: "Shipped" }, { state: "ready", title: "Pick up", paths: [] },
    { state: "blocked", title: "Blocked", machine: "laptop" }, { state: "cancelled", title: "Duplicate" },
    { state: "running", title: "Working", id: "tsk_1", assignee: "codex:a" },
    { state: "waiting_for_input", title: "Waiting", paths: ["app/main.js"] },
  ];
  const active = [
    "6 tasks · 1 completed · 1 ready · 1 blocked · 1 cancelled · 1 running · 1 waiting_for_input",
    "[running] Working (tsk_1)", "  Assignee: codex:a",
    "[blocked] Blocked", "  Machine: laptop",
    "[waiting_for_input] Waiting", "  Paths: app/main.js", "[ready] Pick up",
  ].join("\n");
  assert.equal(taskListText(tasks), active);
  assert.equal(taskListText(tasks, false, true), active + "\n[completed] Shipped\n[cancelled] Duplicate");
  assert.equal(taskListText([tasks[0]]), "1 task · 1 completed");
  assert.equal(tasks[0].title, "Shipped");
});

test("task list counts matching tasks by state, including finished work", () => {
  const tasks = [{ state: "ready" }, { state: "completed" }, { state: "ready" }];
  assert.match(taskListText({ items: tasks }), /^3 tasks · 2 ready · 1 completed\n/);
  assert.equal(taskListText(tasks, true), "3 tasks · 2 ready · 1 completed");
  assert.equal(taskListText([], true), "0 tasks");
  assert.equal(taskListText({ tasks: [] }), "0 tasks");
  assert.equal(taskListText({ error: "unexpected response" }), null);
});

test("task list --count keeps the filters and omits individual task details", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "memro-task-count-"));
  const previous = process.env;
  process.env = { ...previous, MEMRO_HOME: home, MEMRO_KEYCHAIN: "off", MEMRO_NO_UPDATE_CHECK: "1",
    MEMRO_DISABLE_AUTO_UPDATE: "1", MEMRO_API_URL: "https://memro.test", MEMRO_API_KEY: "fake" };
  t.after(async () => {
    process.env = previous;
    await fs.rm(home, { recursive: true, force: true });
  });
  const lines = [];
  t.mock.method(console, "log", line => lines.push(line));
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ tasks: [{ title: "Private task", state: "ready" }] }));
  await main(["task", "list", "--repo", "shop", "--count", "--state", "ready"]);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(String(request.mock.calls[0].arguments[0]), "https://memro.test/coordination/tasks?repo=shop&state=ready");
  assert.deepEqual(lines, ["1 task · 1 ready"]);
  request.mock.mockImplementation(async () => Response.json({ tasks: [{ title: "Done", state: "completed" }] }));
  await main(["task", "list", "--all", "--repo", "shop"]);
  assert.equal(String(request.mock.calls[1].arguments[0]), "https://memro.test/coordination/tasks?repo=shop");
  assert.equal(lines[1], "1 task · 1 completed\n[completed] Done");
  await main(["task", "list", "--state", "completed"]);
  assert.equal(lines[2], lines[1]);
});
