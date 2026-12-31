// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { tasksFor, takeTask } from "../../../cli/src/task-pickup.js";
import { writeState } from "../../../cli/src/status.js";

const named = process.argv[2] === "named";
const server = new URL(process.env.MODEL_SERVER);
assert.equal(server.hostname, "127.0.0.1");
const session = "codex:runner";
const dir = path.join(process.env.MEMRO_HOME, ".memro");
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, "local.json"), JSON.stringify({ start_tasks: true }));
writeState(session, { state: "idle", asked: false, at: Date.now() });
async function call(route, body, method = body ? "POST" : "GET", actor = session) {
  const res = await fetch(server.origin + route, {
    method, redirect: "error",
    headers: { Authorization: "Bearer " + process.env.MODEL_KEY, "Content-Type": "application/json", "X-Session-Id": actor },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw new Error(method + " " + route + " " + res.status + " " + (await res.text()).slice(0, 120));
  return res.status === 204 ? null : res.json();
}

const list = "/coordination/tasks";
const create = (title, assignee) => call(list, {
  title, brief: "Synthetic assignment", repo: "demo", assignee, machine: os.hostname(),
}, "POST", "codex:owner");
const prerequisite = await create("Prerequisite", "codex:owner");
const initial = await create("Review export", named ? session : "any:codex");
const route = list + "/" + initial.id;
const { tasks } = await call(list + "?state=ready");
const mine = tasksFor(tasks, session, "codex", "demo");
assert.equal(mine.length, 1);
const userId = mine[0].created_by.user_id;
assert.ok(userId);
let changed, delivery = false;
const picked = await takeTask({
  session, userId, tasks: mine,
  async memory() {
    if (named) changed = await call(route, { assignee: "codex:other" }, "PUT", "codex:owner");
    return "";
  },
  async api(url, payload, method) {
    if (!named && url === route && method === "PUT" && !changed) {
      changed = await call(route, { after: [prerequisite.id] }, "PUT", "codex:owner");
    }
    return call(url, payload, method);
  },
  deliver() { delivery = true; return true; },
});
assert.ok(changed);
const stored = await call(route);
console.log(JSON.stringify({ observed: initial.assignment_revision, updated: changed.assignment_revision,
  final: stored.assignment_revision, owner: stored.assignee, state: stored.state, delivery, picked: Boolean(picked) }));
assert.equal(delivery, false, "an ineligible task reached delivery");
assert.equal(picked, null);
assert.equal(stored.assignee, named ? "codex:other" : "any:codex");
assert.equal(stored.state, named ? "ready" : "queued");
assert.equal(stored.assignment_revision, changed.assignment_revision);
