// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile, execFileSync } from "../src/child.js";
import { coordinatorHome } from "../test-support/coordinator.js";

const home = coordinatorHome(test, "memro-scope-");
const settings = path.join(home, ".memro");
fs.mkdirSync(settings);
const credentials = value => fs.writeFileSync(path.join(settings, "credentials.json"), JSON.stringify(value));
const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
const run = (cwd, ...args) => promisify(execFile)(process.execPath, [cli, ...args], {
  cwd, encoding: "utf8", timeout: 20000,
});
function repo(label) {
  const dir = path.join(home, label, "shop");
  execFileSync("git", ["init", "-q", dir]);
  return dir;
}

test("offline CLI isolates two empty repos with the same name and keeps unscoped legacy notes", async t => {
  credentials({ mode: "local" });
  fs.writeFileSync(path.join(settings, "local.json"), JSON.stringify({ enabled: true }));
  const { serve } = await import("../src/local.js");
  const coordinator = await serve({ port: 0, cloud: null });
  t.after(() => coordinator.close());
  const a = repo("one"), b = repo("two");
  const nested = path.join(a, "src");
  fs.mkdirSync(nested);
  await run(home, "remember", "jasper legacy note");
  await run(a, "remember", "jasper private apples");
  await run(b, "remember", "jasper private oranges");
  const first = await run(nested, "recall", "jasper");
  const second = await run(b, "recall", "jasper");
  assert.match(first, /private apples/);
  assert.doesNotMatch(first, /private oranges/);
  assert.match(second, /private oranges/);
  assert.doesNotMatch(second, /private apples/);
  for (const result of [first, second]) assert.match(result, /legacy note/);
  assert.doesNotMatch(await run(home, "recall", "jasper"), /private/);
});

test("local server CLI sends distinct project IDs on writes and searches, even without a writable marker", async t => {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    let raw = "";
    for await (const part of req) raw += part;
    calls.push([url.pathname, raw ? JSON.parse(raw).project_id : url.searchParams.get("project_id")]);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "saved", results: [] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  credentials({ local_stack: "fixture", api_url: "http://127.0.0.1:" + server.address().port, api_key: "memro_sk_fixture" });
  const a = repo("three"), b = repo("four");
  fs.writeFileSync(path.join(a, ".memro"), "already in use");
  fs.mkdirSync(path.join(b, ".memro"));
  fs.writeFileSync(path.join(b, ".memro", "project"), "existing-id\n");
  for (const cwd of [a, b]) {
    await run(cwd, "remember", "scoped note");
    await run(cwd, "recall", "scoped");
  }
  const first = calls[0][1];
  assert.ok(first && first !== "existing-id" && !first.includes(home));
  assert.deepEqual(calls, [["/memory", first], ["/search", first], ["/memory", "existing-id"], ["/search", "existing-id"]]);
  assert.equal(fs.readFileSync(path.join(a, ".memro"), "utf8"), "already in use");
  fs.unlinkSync(path.join(a, ".memro"));
  await run(a, "recall", "scoped");
  assert.equal(calls.at(-1)[1], first, "restoring write access keeps earlier notes reachable");
  assert.equal(fs.readFileSync(path.join(a, ".memro", "project"), "utf8").trim(), first);
  await run(home, "recall", "scoped");
  assert.ok(calls.at(-1)[1], "outside a repo must never request an all-project search");
});

test("concurrent first use never gives a second agent a temporary project ID", async t => {
  const { projectOf } = await import("../src/hook.js");
  const cwd = repo("concurrent");
  const marker = path.join(cwd, ".memro", "project");
  // Run a second resolver after exclusive creation but before the first
  // writer can put any content into its file. No timing assumptions.
  const open = fs.openSync;
  let second, paused = false;
  t.mock.method(fs, "openSync", (file, flags, ...rest) => {
    const fd = open(file, flags, ...rest);
    if (!paused && flags === "wx" && path.basename(file).startsWith("project")) {
      paused = true;
      second = projectOf(cwd);
    }
    return fd;
  });
  const first = projectOf(cwd);
  assert.ok(paused);
  assert.match(first, /^[0-9a-f-]{36}$/);
  assert.equal(second, first);
  assert.equal(fs.readFileSync(marker, "utf8").trim(), first);
  assert.deepEqual(fs.readdirSync(path.dirname(marker)), ["project"]);
});

test("filesystems without hard links pin the fallback and keep it across a move", async t => {
  const { projectOf } = await import("../src/hook.js");
  const cwd = repo("no-links");
  t.mock.method(fs, "linkSync", () => { throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" }); });
  const first = projectOf(cwd);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.deepEqual(fs.readdirSync(path.join(cwd, ".memro")), ["project"]);
  const moved = cwd + "-moved";
  fs.renameSync(cwd, moved);
  assert.equal(projectOf(moved), first);
});

function linked(primary, label) {
  const dir = path.join(home, label);
  execFileSync("git", ["-C", primary, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "commit", "-q", "--allow-empty", "-m", "initial"]);
  execFileSync("git", ["-C", primary, "worktree", "add", "-q", "--detach", dir]);
  return dir;
}

test("offline decisions follow linked worktrees before a project marker is committed", async t => {
  credentials({ mode: "local" });
  fs.writeFileSync(path.join(settings, "local.json"), JSON.stringify({ enabled: true }));
  const { serve } = await import("../src/local.js");
  const coordinator = await serve({ port: 0, cloud: null });
  t.after(() => coordinator.close());
  const primary = repo("worktree-first");
  const other = linked(primary, "other checkout");
  await run(other, "remember", "cobalt invoices are reviewed on Tuesday");
  assert.equal(fs.existsSync(path.join(primary, ".memro", "project")), false);
  assert.match(await run(primary, "recall", "cobalt"), /reviewed on Tuesday/);
  assert.doesNotMatch(await run(repo("independent"), "recall", "cobalt"), /reviewed on Tuesday/);
});

test("linked checkout inherits an uncommitted primary marker but keeps its own existing history", async () => {
  const { projectOf } = await import("../src/hook.js");
  const primary = repo("primary-first");
  const id = projectOf(primary);
  const other = linked(primary, "detached");
  assert.equal(projectOf(other), id);
  fs.writeFileSync(path.join(other, ".memro", "project"), "earlier-linked-scope\n");
  assert.equal(projectOf(other), "earlier-linked-scope");
  assert.equal(projectOf(primary), id);
});

test("simultaneous first use from two worktrees chooses one complete marker", async t => {
  const { projectOf } = await import("../src/hook.js");
  const primary = repo("racing");
  const other = linked(primary, "other racing checkout");
  const open = fs.openSync;
  let second, paused = false;
  t.mock.method(fs, "openSync", (file, flags, ...rest) => {
    const fd = open(file, flags, ...rest);
    if (!paused && flags === "wx" && path.basename(path.dirname(file)) === "worktrees") {
      paused = true;
      second = projectOf(other);
    }
    return fd;
  });
  const first = projectOf(primary);
  assert.ok(paused);
  assert.match(first, /^[0-9a-f-]{36}$/);
  assert.equal(second, first);
  assert.equal(projectOf(other), first);
});
