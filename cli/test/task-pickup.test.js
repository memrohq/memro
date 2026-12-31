// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "memro-task-pickup-"));
process.env.HOME = process.env.USERPROFILE = process.env.MEMRO_HOME = HOME;
delete process.env.MEMRO_HOOKS_DIR;
const { forgetLocalCoordinator, handle } = await import("../src/hook.js");
const { readState, writeState } = await import("../src/status.js");
const { startTask, wakeIdle } = await import("../src/task-pickup.js");
const cwd = path.join(HOME, "memro");
const cfg = { api: "https://api.test", apiKey: "k" };
const A = "claude-code:aaaaaaaa", B = "claude-code:bbbbbbbb";
const settings = (extra) => fs.writeFileSync(path.join(HOME, ".memro", "local.json"), JSON.stringify({ enabled: false, ...extra }));
let tasks, leases, puts, listed;

beforeEach(() => {
  for (const dir of [".memro", "memro"]) {
    fs.rmSync(path.join(HOME, dir), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    fs.mkdirSync(path.join(HOME, dir), { recursive: true });
  }
  settings({ start_tasks: true });
  forgetLocalCoordinator();
  [tasks, leases, puts, listed] = [[], new Map(), [], 0];
  globalThis.fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    const id = pathname.match(/tasks\/(tsk_\w+)$/)?.[1];
    if (pathname === "/auth/whoami") return Response.json({ user_id: "me" });
    if (pathname === "/coordination/tasks") { listed++; return Response.json({ tasks: structuredClone(tasks) }); }
    if (id && init.method === "PUT") {
      const task = tasks.find((item) => item.id === id);
      if (task.state !== "ready" || (body.expected_assignee != null && task.assignee !== body.expected_assignee)) return new Response("", { status: 409 });
      puts.push([id, body.assignee]);
      return Response.json(Object.assign(task, { assignee: body.assignee }));
    }
    if (id) return Response.json(tasks.find((item) => item.id === id));
    if (pathname === "/coordination/release" && body.resource?.startsWith("tasks/")) {
      if (leases.get(body.resource) === body.session_id) leases.delete(body.resource);
      return Response.json({ released: true });
    }
    if (pathname === "/coordination/claim" && body.resource.startsWith("tasks/")) {
      const granted = !leases.has(body.resource) || leases.get(body.resource) === body.session_id;
      if (granted) leases.set(body.resource, body.session_id);
      return Response.json({ granted });
    }
    return Response.json({ granted: true, claims: [], intents: [] });
  };
});
test.after(() => fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }));

const task = (extra = {}) => ({ id: "tsk_1", state: "ready", title: "Fix login", repo: "memro", brief: "Make it work", paths: ["cli/src"], assignee: A, machine: null,
  created_by: { kind: "agent", user_id: "me" }, ...extra });
const event = (name, session = A, extra = {}, tool = "claude-code") => handle({ hook_event_name: name, session_id: session.split(":")[1] + "-1111-2222-3333-444444444444", cwd,
  last_assistant_message: "Done.", ...extra }, cfg, tool);
const any = (extra) => task({ assignee: "any:claude", machine: os.hostname(), ...extra });

test("an agent that finishes its turn starts its task once", async () => {
  tasks = [task()];
  const out = await event("Stop");
  assert.equal(out.decision, "block");
  for (const part of ["tsk_1", "Fix login", "Make it work", "cli/src"]) assert.ok(out.reason.includes(part), part);
  assert.equal(await event("Stop", A, { stop_hook_active: true }), null, "one task per prompt");
  assert.notEqual((await event("Stop"))?.decision, "block", "never the same task twice");
});

test("without the opt-in it only shows a notice, once", async () => {
  for (const start_tasks of [undefined, false, "yes"]) {
    settings({ start_tasks });
    tasks = [task({ id: "tsk_" + String(start_tasks) })];
    const out = await event("Stop");
    assert.equal(out.decision, undefined);
    assert.match(out.systemMessage, /next task waiting.*Fix login/);
    assert.equal(await event("Stop"), null);
  }
});

test("a teammate's task never starts by itself", async () => {
  for (const created_by of [{ kind: "human", user_id: "teammate" }, { kind: "agent" }, undefined]) {
    tasks = [task({ created_by })];
    assert.notEqual((await event("Stop"))?.decision, "block");
  }
});

test("an agent that just asked the person something waits", async () => {
  tasks = [task()];
  for (const last_assistant_message of ["Should I merge it?", "Want me to **deploy?**", "\u3088\u308d\u3057\u3044\u3067\u3059\u304b\uff1f"]) {
    assert.notEqual((await event("Stop", A, { last_assistant_message }))?.decision, "block", last_assistant_message);
  }
  assert.equal((await event("Stop")).decision, "block", "it starts after the answer");
});

test("tasks for another window, machine, tool or repo are left alone", async () => {
  tasks = [task({ assignee: B }), task({ machine: "elsewhere" }), any({ machine: "elsewhere" }), any({ machine: null }), any({ assignee: "any:codex" }),
    any({ repo: "memro-cloud" }), task({ state: "claimed" }), task({ assignee: "" }), task({ id: "../x" })];
  assert.equal(await event("Stop"), null);
});

test("two idle agents racing for one open task: exactly one starts it", async () => {
  for (let i = 0; i < 5; i++) {
    tasks = [any({ id: "tsk_race" + i })];
    for (const session of [A, B]) await event("UserPromptSubmit", session, { prompt: "carry on" });
    puts = [];
    const started = (await Promise.all([event("Stop", A), event("Stop", B)])).filter((out) => out?.decision === "block");
    assert.equal(started.length, 1);
    assert.equal(puts.length, 1);
    assert.ok([A, B].includes(tasks[0].assignee), "the board shows who has it");
  }
});

for (const legacy of [false, true]) test(`a dependency added during pool pickup prevents delivery (legacy server: ${legacy})`, async () => {
  tasks = [any({ assignment_revision: 0 })];
  const real = globalThis.fetch;
  const writes = [];
  globalThis.fetch = async (url, init) => {
    if (init?.method !== "PUT") return real(url, init);
    const body = JSON.parse(init.body);
    writes.push(body);
    const item = tasks[0];
    item.state = "queued"; // Added after the read, without changing the assignment revision.
    if (!legacy && body.require_ready) return new Response("", { status: 409 });
    return Response.json(Object.assign(item, { assignee: body.assignee, assignment_revision: item.assignment_revision + 1 }));
  };
  assert.equal(await event("Stop"), null);
  assert.equal(writes[0].require_ready, true);
  assert.equal(writes.length, legacy ? 2 : 1);
  if (legacy) {
    assert.equal(writes[1].expected_assignment_revision, 1);
    assert.equal(writes[1].expected_assignee, A);
    assert.equal(writes[1].require_ready, undefined);
  }
  assert.equal(tasks[0].assignee, "any:claude");
  assert.equal(leases.size, 0);
  tasks[0].state = "ready";
  globalThis.fetch = real;
  assert.equal((await event("Stop")).decision, "block", "eligible again when dependencies finish");
});

test("pool pickup starts with the paths returned by the assignment", async () => {
  tasks = [any()];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method === "PUT") tasks[0].paths = ["new/path"];
    return real(url, init);
  };
  assert.match((await event("Stop")).reason, /new\/path/);
});

test("a task a worker took first is not started", async () => {
  tasks = [any()];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method === "PUT") tasks[0].state = "claimed";
    return real(url, init);
  };
  assert.notEqual((await event("Stop"))?.decision, "block");
});

test("a busy agent hears about a waiting task at a tool call, checked once a minute", async () => {
  tasks = [task()];
  const tool = { tool_name: "Read", tool_input: { file_path: "a" }, tool_response: {} };
  assert.match((await event("PostToolUse", A, tool)).hookSpecificOutput.additionalContext, /next task waiting.*Fix login/);
  const before = listed;
  assert.ok(!JSON.stringify(await event("PostToolUse", A, tool) ?? "").includes("next task"));
  assert.equal(listed, before);
});

test("Codex picks up its tasks too, and other tools are left alone", async () => {
  tasks = [any({ assignee: "any:codex" })];
  assert.equal((await event("Stop", "codex:cccccccc", {}, "codex")).decision, "block");
  const before = listed;
  await event("Stop", "cursor:dddddddd", {}, "cursor");
  assert.equal(listed, before);
});

const pane = { workspace: { kind: "herdr", id: "w1:p2", verified: true }, repo: "memro", state: "idle" };
/** One wake-up check, a while after the agent's last turn. */
async function wake({ runs = [{ ...pane, session_id: A }], later = 61_000, status = "idle", exec = () => "" } = {}) {
  const prompts = [];
  const run = (bin, args) => {
    if (args.includes("list")) return JSON.stringify({ result: { agents: runs.map((r) => ({ pane_id: r.workspace.id, agent: "claude", agent_status: status, agent_session: { value: r.session_id } })) } });
    prompts.push(args);
    return exec();
  };
  const woken = await wakeIdle({ api: cfg.api, key: "k", runs, now: () => Date.now() + later, has: (name) => name === "herdr", run });
  return { woken, prompts };
}

test("an idle agent is woken for a task assigned later, once", async () => {
  await event("Stop");
  tasks = [any()];
  assert.deepEqual((await wake({ later: 0 })).woken, [], "the turn only just ended");
  const { woken, prompts } = await wake();
  assert.deepEqual(woken, [{ session: A, task: "tsk_1" }]);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].at(-1).includes("Make it work"));
  assert.equal(tasks[0].assignee, A);
  tasks.push(task({ id: "tsk_2" }));
  assert.deepEqual((await wake()).prompts, [], "one task after each prompt from the person");
});

test("an idle agent is left alone when it asked something, lacks the opt-in or the task is a teammate's", async () => {
  tasks = [];
  await event("Stop", A, { last_assistant_message: "Which one do you want?" });
  tasks = [task()];
  assert.deepEqual((await wake()).prompts, []);
  await event("UserPromptSubmit", A, { prompt: "the first" });
  assert.deepEqual((await wake()).prompts, [], "it is working");
  tasks = [];
  await event("Stop");
  tasks = [task({ created_by: { user_id: "teammate" } })];
  assert.deepEqual((await wake()).prompts, []);
  tasks = [task()];
  settings({ start_tasks: false });
  assert.deepEqual((await wake()).prompts, []);
});

test("a window that can't take the prompt gives a shared task back", async () => {
  await event("Stop");
  tasks = [any()];
  assert.deepEqual((await wake({ status: "working" })).woken, []);
  assert.equal(tasks[0].assignee, "any:claude");
  const before = puts.length;
  await wake();
  assert.equal(puts.length, before, "it isn't taken and returned every minute");
  assert.equal((await event("Stop")).decision, "block", "the agent can still start it itself");
});

test("a prompt that may have arrived is not sent again", async () => {
  await event("Stop");
  tasks = [task()];
  const exec = () => { throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }); };
  assert.equal((await wake({ exec })).woken.length, 1);
  assert.deepEqual((await wake()).prompts, []);
});

test("a task prompt isn't taken for the person's words", async () => {
  fs.mkdirSync(path.join(cwd, ".git"));
  const prompt = startTask(task({ brief: "Never use tabs in this repo. Always run the linter first." }), A);
  await event("UserPromptSubmit", A, { prompt });
  assert.ok(!fs.existsSync(path.join(cwd, ".memro", "rules.md")), "no standing rules from a task");
  tasks = [task({ id: "tsk_next" })];
  assert.notEqual((await event("Stop"))?.decision, "block", "a woken agent doesn't chain on");
  await event("UserPromptSubmit", A, { prompt: "thanks, carry on" });
  assert.equal((await event("Stop")).decision, "block");
});

test("at 15% quota left Stop announces a task without taking it, then starts after reset", async () => {
  const quota = { used_percent: 85, resets_at: new Date(Date.now() + 3600000).toISOString() };
  writeState(A, { quota });
  tasks = [any()];
  const notice = await event("Stop");
  assert.notEqual(notice?.decision, "block");
  assert.match(notice?.systemMessage ?? "", /next task waiting.*Fix login/);
  assert.equal(leases.size, 0);
  assert.deepEqual(puts, []);
  writeState(A, { quota: { ...quota, resets_at: new Date(Date.now() - 1000).toISOString() } });
  assert.equal((await event("Stop"))?.decision, "block");
});

test("an idle agent at its limit leaves a named assignment pending until quota recovers", async () => {
  await event("Stop");
  tasks = [task()];
  const quota = (used_percent) => writeState(A, { ...readState(A), quota: { used_percent } });
  quota(100);
  assert.deepEqual((await wake()).prompts, []);
  quota(84.9);
  assert.equal((await wake()).prompts.length, 1);
});

test("a named assignment moved during memory loading cannot start or notify its former owner", async () => {
  tasks = [task({ assignment_revision: 0 })];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (new URL(url).pathname === "/coordination/working-memory") {
      Object.assign(tasks[0], { assignee: B, assignment_revision: 1 });
    }
    return real(url, init);
  };
  assert.equal(await event("Stop"), null);
  assert.ok(!readState(A).auto_task);
  assert.deepEqual(puts, []);
  assert.equal((await event("Stop", B))?.decision, "block");
});

for (const [label, change] of [
  ["a later assignment to the same session", { assignment_revision: 2 }],
  ["a new prerequisite", { state: "queued" }],
  ["another machine", { machine: "other-" + os.hostname() }],
  ["another creator", { created_by: { user_id: "peer" } }],
]) test("a named idle pickup rechecks " + label, async () => {
  await event("Stop");
  tasks = [task({ assignment_revision: 0 })];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (new URL(url).pathname === "/coordination/working-memory") Object.assign(tasks[0], change);
    return real(url, init);
  };
  assert.deepEqual((await wake()).prompts, []);
  assert.deepEqual(puts, []);
  assert.ok(!readState(A).auto_task);
  // An obsolete attempt must not consume a later, valid wake.
  globalThis.fetch = real;
  tasks = [task({ assignment_revision: 3 })];
  assert.equal((await wake()).prompts.length, 1);
});

test("a named pickup still requires consent after its final task read", async () => {
  tasks = [task()];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (new URL(url).pathname === "/coordination/tasks/tsk_1") settings({ start_tasks: false });
    return real(url, init);
  };
  assert.notEqual((await event("Stop"))?.decision, "block");
  assert.ok(!readState(A).auto_task);
  assert.deepEqual(puts, []);
});

test("a path edit keeps the assignment and the prompt uses the refreshed paths", async () => {
  tasks = [task({ assignment_revision: 0 })];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (new URL(url).pathname === "/coordination/working-memory") tasks[0].paths = ["src/current.js"];
    return real(url, init);
  };
  const out = await event("Stop");
  assert.equal(out.decision, "block");
  assert.match(out.reason, /src\/current.js/);
  assert.doesNotMatch(out.reason, /cli\/src/);
});

test("a new human wait while loading task memory prevents a stale wake", async () => {
  await event("Stop");
  tasks = [any()];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (new URL(url).pathname === "/coordination/working-memory") {
      writeState(A, { ...readState(A), state: "waiting_for_you" });
    }
    return real(url, init);
  };
  assert.deepEqual((await wake()).prompts, []);
  assert.equal(tasks[0].assignee, "any:claude");
  assert.deepEqual(puts, [], "eligibility is checked before claiming ownership");
  assert.equal(leases.size, 0);
  assert.equal(readState(A).state, "waiting_for_you");
  globalThis.fetch = real;
  assert.equal((await event("Stop", B))?.decision, "block", "a peer can start immediately");
});

test("Stop rechecks consent after reading working memory and gives shared work back", async () => {
  tasks = [any()];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (new URL(url).pathname === "/coordination/working-memory") settings({ start_tasks: false });
    return real(url, init);
  };
  const notice = await event("Stop");
  assert.notEqual(notice?.decision, "block");
  assert.match(notice?.systemMessage ?? "", /next task waiting/);
  assert.equal(tasks[0].assignee, "any:claude");
  assert.equal(readState(A).auto_task, undefined);
});

test("tasks beyond the three displayed notices stay unread for the next event", async () => {
  settings({ start_tasks: false });
  tasks = [1, 2, 3, 4].map(i => task({ id: "tsk_" + i }));
  const first = await event("Stop");
  assert.doesNotMatch(first.systemMessage, /tsk_4/);
  const next = await event("Stop");
  assert.match(next?.systemMessage ?? "", /tsk_4/);
  assert.doesNotMatch(next.systemMessage, /tsk_[123]/);
});

test("a reset in one Codex window does not clear a second low quota window", async () => {
  const file = path.join(cwd, "session.jsonl");
  const now = Date.now() / 1000;
  fs.writeFileSync(file, JSON.stringify({ payload: { rate_limits: {
    primary: { used_percent: 100, resets_at: now - 60, window_minutes: 300 },
    secondary: { used_percent: 90, resets_at: now + 3600, window_minutes: 10080 },
  } } }));
  tasks = [any({ assignee: "any:codex" })];
  const result = await event("Stop", "codex:cccccccc", { transcript_path: file }, "codex");
  assert.notEqual(result?.decision, "block");
  assert.match(result?.systemMessage ?? "", /next task waiting/);
  assert.deepEqual(puts, []);
});

test("cancelling pickup cannot undo a newer assignment", async () => {
  tasks = [any()];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const response = await real(url, init);
    if (init?.method === "PUT" && JSON.parse(init.body).assignee === A) {
      tasks[0].assignee = B;
      settings({ start_tasks: false });
    }
    return response;
  };
  assert.notEqual((await event("Stop"))?.decision, "block");
  assert.equal(tasks[0].assignee, B);
  assert.equal(leases.size, 0);
});

test("a rejected wake retries a failed return on the next idle check without waking twice", async () => {
  await event("Stop");
  tasks = [any({ assignment_revision: 1, updated_at: "2026-12-30T00:00:00Z" })];
  const real = globalThis.fetch;
  let returns = 0;
  globalThis.fetch = async (url, init) => {
    if (init?.method === "PUT" && JSON.parse(init.body).assignee === "any:claude") {
      if (++returns <= 2) return new Response("", { status: 503 });
    }
    return real(url, init);
  };
  await wake({ status: "working" });
  assert.equal(returns, 2);
  assert.equal(tasks[0].assignee, A);
  Object.assign(tasks[0], { paths: ["other.js"], updated_at: "2026-12-30T00:00:03Z" });
  assert.deepEqual((await wake()).prompts, []);
  assert.equal(returns, 3);
  assert.equal(tasks[0].assignee, "any:claude");
  assert.equal(leases.size, 0);
});

test("a confirmed reassignment conflict ends cleanup immediately", async () => {
  await event("Stop");
  tasks = [any()];
  const real = globalThis.fetch;
  let returns = 0;
  globalThis.fetch = async (url, init) => {
    if (init?.method === "PUT" && JSON.parse(init.body).assignee === "any:claude") {
      returns++;
      tasks[0].assignee = B;
      return new Response("", { status: 409 });
    }
    return real(url, init);
  };
  await wake({ status: "working" });
  await wake();
  assert.equal(returns, 1);
  assert.equal(tasks[0].assignee, B);
});

test("a lost return response cannot undo a later pickup by the same session", async () => {
  await event("Stop");
  tasks = [any({ assignment_revision: 1, updated_at: "2026-12-30T00:00:00Z" })];
  const real = globalThis.fetch;
  const returns = [];
  globalThis.fetch = async (url, init) => {
    if (init?.method !== "PUT") return real(url, init);
    const body = JSON.parse(init.body);
    if (body.assignee === A) {
      tasks[0].assignment_revision = 2;
      return real(url, init);
    }
    returns.push(body.expected_assignment_revision);
    if (returns.length === 1) {
      await real(url, init);
      Object.assign(tasks[0], { assignee: A, assignment_revision: 4 });
      throw new Error("response lost");
    }
    if (body.expected_assignment_revision && body.expected_assignment_revision !== tasks[0].assignment_revision) return new Response("", { status: 409 });
    return real(url, init);
  };
  await wake({ status: "working" });
  assert.equal(tasks[0].assignee, A);
  assert.deepEqual(returns, [2, 2]);
});
