// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { agentRows, main } from "../src/cli.js";
import { boardVersion, openAgentPRs, renderAgents, renderConflicts, renderMachines } from "../src/board.js";
import { probeBoard } from "../src/doctor.js";

const now = Date.parse("2026-12-23T12:00:00Z");
const current = "0.1.18+123456789abc";
const lease = (id, status = {}, ms = 1000) => ({
  resource: "agents/" + id, session_id: id, heartbeat_at: new Date(now - ms).toISOString(),
  status: { v: 1, machine: "box", platform: "windows", hook: current, state: "working", ...status },
});

test("machines uses newest live rows, folds host casing, and counts each state once", () => {
  const live = lease("codex:s");
  const old = lease("codex:s", { state: "crashed" }, 60000);
  const gone = { ...old, released_at: live.heartbeat_at, heartbeat_at: new Date(now).toISOString() };
  const rows = agentRows([live, old, gone, lease("cursor:a", { machine: "BOX", state: "waiting_for_you" }, 2000),
    lease("opencode:b", {}, 4000), lease("gemini-cli:c", { machine: "mac", platform: "mac", state: "idle" }, 3600000)]);
  const view = renderMachines(rows, now, current);
  assert.match(view, /box · Windows · last seen 1s ago · 2 working, 1 waiting for you/);
  assert.match(view, /mac · macOS · last seen 1h ago · 1 idle/);
  assert.doesNotMatch(view, /offline|crashed|connect there/);
  assert.match(view, /0\.1\.18\+123456789abc/);
});

test("only working reports older than ten minutes are marked stale", () => {
  const minute = 60_000;
  const old = lease("codex:old", {}, 42 * minute);
  const rows = agentRows([old, lease("codex:live", {}, 10 * minute)]);
  assert.match(renderAgents(rows, now), /working · stale 42m(?! ago)/);
  assert.match(renderMachines(rows, now, current), /1 working, 1 working \(stale\)/);
  assert.match(renderAgents(agentRows([lease("codex:s", {}, 10 * minute + 1)]), now), /working · stale 10m/);
  for (const claim of [lease("codex:s", {}, 10 * minute), { ...old, heartbeat_at: undefined },
    lease("codex:s", { state: "idle" }, 42 * minute), lease("codex:s", { state: "waiting_for_you" }, 42 * minute)]) {
    const row = agentRows([claim]);
    assert.doesNotMatch(renderAgents(row, now), /stale/);
    assert.doesNotMatch(renderMachines(row, now, current), /stale/);
  }
});

test("hook versions distinguish missing data, different builds, outdated and newer releases", async () => {
  assert.match(await boardVersion(), /^\d+\.\d+\.\d+(\+[0-9a-f]{12})?$/);
  const view = (hook) => renderMachines(agentRows([lease("codex:s", { hook })]), now, current);
  for (const hook of [undefined, "unknown", "not a build"]) {
    assert.match(view(hook), /unverified · run npx memro-cli connect there/);
    assert.doesNotMatch(view(hook), /out of date/);
  }
  assert.match(view("0.1.9+123456789abc"), /out of date · run npx memro-cli connect there/);
  assert.match(view("0.1.18+eeeeeeeeeeee"), /different build · run npx memro-cli connect there/);
  assert.doesNotMatch(view("0.1.100+123456789abc"), /connect there/);
});

const tools = ["claude-code", "codex", "gemini-cli", "opencode", "cursor", "vscode", "antigravity", "windsurf"];
for (const tool of tools) {
  test(tool + " status displays branch, work, holds and results on all platforms", () => {
    for (const [platform, name, root] of [
      ["windows", "Windows", "D:\\Work\\Repo"], ["mac", "macOS", "/Users/dev/Repo"], ["linux", "Linux", "/home/dev/Repo"],
    ]) {
      const session = tool + ":busy";
      const url = "https://github.com/example/repo/pull/22";
      const claim = lease(session, { platform, tool, task: "Review imports", branch: "fix/imports", repo: "repo",
        checkout: root + "@box", state: "waiting_for_you", waiting_reason: "approval", now: "Running tests",
        changed_files: [{ path: root + "/src/a.js" }], results: { prs: [url, "https://invalid.invalid/path"],
          last_pr: { action: "opened", url }, tests: { command: "node --test", ok: false } } });
      const file = { resource: "repo/file", session_id: session };
      const out = renderAgents(agentRows([claim, file, file]), now, { full: true });
      for (const value of [session, name, "waiting for you", "Waiting  approval", "1s ago", "Review imports", "fix/imports",
        root + "/src/a.js", "Holds  repo/file", "PR opened " + url, "Tests failed", "node --test", "Running tests"]) {
        assert.ok(out.includes(value), value);
      }
      assert.equal(out.split(url).length, 2);
      assert.doesNotMatch(out, /invalid\.invalid/);
    }
  });
}

test("agents compact and full snapshots with 30 changes, 16 holds and 9 PRs", async () => {
  const names = (n, prefix) => Array.from({ length: n }, (_, i) => prefix + (i + 1));
  const files = names(30, "src/f"), holds = names(16, "app/h");
  const prs = names(9, "https://github.com/org/app/pull/");
  prs[2] = "https://github.com/org/mobile/pull/70";
  const task = "Check the checkout\n" + "x".repeat(90);
  const row = lease("codex:s", { repo: "app", branch: "topic", task, changed_files: files,
    changed_symbols: [], used_symbols: [], now: "PR merged " + prs[8],
    results: { prs, last_pr: { action: "merged", url: prs[8] },
      tests: { ok: true, command: "node --test", at: new Date(now - 2 * 86400_000).toISOString() } } });
  const rows = agentRows([row, ...holds.map(resource => ({ resource, session_id: "codex:s" }))]);
  const openPRs = await openAgentPRs(rows, async query => {
    assert.match(query, /repository\(owner:"org",name:"mobile"\).*pullRequest\(number:70\)/);
    assert.doesNotMatch(query, /checkout|src\/|number:9\)/);
    return Object.fromEntries(["MERGED","OPEN","OPEN","CLOSED","OPEN"].map((state,i) => ["r"+i, { pullRequest:{ state } }]));
  });
  const header = ["box · Windows · last seen 1s ago", "  codex:s · Codex · working · 1s ago"];
  const compact = renderAgents(rows, now, { width: 64, openPRs });
  assert.equal(compact, [...header, "    Task  Check the checkout " + "x".repeat(34) + "…",
    "    app · branch topic", "    Changed  3 files: src/f1, src/f2, src/f3 +27 more",
    "    Holds  3 files: app/h1, app/h2, app/h3 +13 more", "    PRs  #2, mobile#70"].join("\n"));
  assert.equal(renderAgents(rows, now, { full: true, width: 64 }), [...header,
    "    Task  " + task.replace("\n", " "), "    app · branch topic", "    Last step  PR merged " + prs[8],
    "    Changed  " + files.join(", "), "    Symbols  0 changed (0 contract), 0 used",
    "    Holds  " + holds.join(", "), "    PRs  " + prs.slice(0,-1).join(", "),
    "    PR merged " + prs[8], "    Tests passed · node --test · 2d ago"].join("\n"));
  const unavailable = await openAgentPRs(rows, () => { throw Error("unavailable"); });
  assert.doesNotMatch(renderAgents(rows, now, { openPRs: unavailable }), /PRs|github\.com/);
  const narrow = renderAgents(rows, now, { width: 42, openPRs });
  assert.ok(narrow.split("\n").every(line => line.length <= 42));
  assert.match(narrow, /\+27 more/);
});

test("a newer worktree event wins over a refreshed primary heartbeat in either order", () => {
  const main = lease("codex:s", { repo:"app", checkout:"/app@box", branch:"main",
    changed_files:["untracked.txt"], event_at_ms: now-5000 }, 100);
  const linked = lease("codex:s", { repo:"app", checkout:"/trees/dispatch@box", branch:"dispatch",
    changed_files:["worker.js"], event_at_ms: now-2000 }, 2000);
  for (const claims of [[main,linked],[linked,main]]) {
    assert.equal(renderAgents(agentRows(claims), now), [
      "box · Windows · last seen 2s ago", "  codex:s · Codex · working · 2s ago",
      "    app · branch dispatch", "    Changed  worker.js",
    ].join("\n"));
  }
});

test("idle prompts stay in full history, but running tasks and fresh tests remain visible", () => {
  const row = lease("codex:s", { state:"idle", task:"A previous request", now:"Checking",
    results:{ tests:{ ok:false, command:"node --test", at:new Date(now - 60000).toISOString() } } });
  const view = renderAgents(agentRows([row]), now);
  assert.match(view, /idle · last task done/);
  assert.match(view, /Tests failed · node --test · 1m ago/);
  assert.doesNotMatch(view, /previous request|Checking/);
  assert.match(renderAgents(agentRows([row]), now, { full:true }), /A previous request/);
  const rows = agentRows([row]);
  rows.get("codex:s").runningTask = "Review changes";
  assert.match(renderAgents(rows, now), /Task  Review changes/);
  assert.doesNotMatch(renderAgents(rows, now), /last task done|previous request/);
});

test("agents omits zero changed files and keeps a positive count when paths are unavailable", () => {
  const view = (files_changed) => renderAgents(agentRows([lease("codex:s", { results: { files_changed } })]), now);
  assert.doesNotMatch(view(0), /Changed/);
  assert.match(view(3), /Changed  3/);
});

test("Tests and Last step stop at the first line before whitespace is normalized", () => {
  const status = { now: "Running npm test\nsecond step", results: { tests: { ok: true, command: "@'\r\nscript body\r\n'@" } } };
  const view = renderAgents(agentRows([lease("codex:s", status)]), now);
  assert.match(view, /Last step  Running npm test$/m);
  assert.match(view, /Tests passed · @'$/m);
  assert.doesNotMatch(view, /second step|script body/);
});

test("Tests and Last step hide PowerShell here-string bodies flattened by older hooks", () => {
  const status = { now: "Running @' script body", results: { tests: { command: '@" script body' } } };
  const view = renderAgents(agentRows([lease("codex:s", status)]), now);
  assert.match(view, /Last step  Running @'…/);
  assert.match(view, /Tests result unknown · @"…/);
  assert.doesNotMatch(view, /script body/);
});

test("Tests and Last step keep 80 characters including the ellipsis only when truncated", () => {
  const prefix = "x".repeat(78) + "🚀";
  for (const [value, expected] of [[prefix + "!", prefix + "!"], [prefix + "!!", prefix + "…"]]) {
    const status = { now: value, results: { tests: { ok: false, command: value } } };
    const view = renderAgents(agentRows([lease("codex:s", status)]), now);
    assert.ok(view.endsWith("Last step  " + expected + "\n    Tests failed · " + expected));
  }
});

test("legacy tags retain checkout host, branches and escaped files without printing control sequences", () => {
  const legacy = { resource: "agents/codex:old", intent: "working · repo — Test \x1b[31m\noutput [C:\\Repo@WORKSTATION] [memro-branch:fix%2Froutes] [memro-files:repo%2Fa%20b,repo%2Fc]" };
  const rows = agentRows([legacy]);
  const view = renderAgents(rows, now);
  assert.match(view, /WORKSTATION/);
  assert.match(view, /Test .*output/);
  assert.match(view, /fix\/routes/);
  assert.match(view, /repo\/a b, repo\/c/);
  assert.doesNotMatch(view, /\x1b|NaN/);
});

test("file-only evidence stays distinct from board status and never exposes cached work", () => {
  const row = { resource: "repo/file", session_id: "codex:a" };
  const rows = agentRows([row], () => ({ at: now, status: { v: 1, state: "working", machine: os.hostname(), task: "private" } }), now);
  assert.match(renderAgents(rows, now), /working \(local hook\)/);
  assert.doesNotMatch(renderAgents(rows, now), /private/);
  assert.match(renderMachines(rows, now, current), /^No machine/);
  assert.match(renderAgents(agentRows([row], () => ({})), now), /no recent hook status/);
});

test("a file hold reports its machine without inventing a status or exposing its intent", () => {
  const host = "builder.example";
  const base = { resource: "repo/x", session_id: "codex:a" };
  for (const evidence of [
    { machine: host },
    { status: { machine: host, task: "private" } },
    { intent: "private [memro-machine:builder.example]" },
    { reason: "private [c:\\repo@builder.example]" },
    { reason: "private [C:/repo@builder.example]" },
    { reason: "private [/Users/dev/repo@builder.example]" },
    { reason: "private [/home/dev/repo@builder.example]" },
  ]) {
    const rows = agentRows([{ ...base, ...evidence }], () => assert.fail("remote hold"), now);
    const view = renderAgents(rows, now);
    assert.match(view, /^builder\.example/);
    assert.match(view, /no recent hook status/);
    assert.doesNotMatch(view, /private|working|crashed/);
    assert.match(renderMachines(rows, now, current), /^No machine/);
  }
  const older = { ...base, machine: "old", heartbeat_at: new Date(now - 5000).toISOString() };
  const recent = { ...base, machine: host, heartbeat_at: new Date(now).toISOString() };
  for (const pair of [[older, recent], [recent, older]]) {
    assert.match(renderAgents(agentRows(pair), now), /^builder\.example/);
    assert.match(renderAgents(agentRows([...pair, lease("codex:a")]), now), /^box /);
  }
});

test("conflicts combine mirrored reports and retain one-sided ranges", () => {
  const report = (peer, lines) => ({ with: peer, files: [{ path: "repo/a b.js", lines }] });
  const rows = agentRows([
    lease("codex:a", { conflicts: [report("claude:b", "3-6"), report("claude:b", "8")] }),
    lease("claude:b", { conflicts: [report("codex:a", "3-6"), report("cursor:c", "42")] }),
    lease("codex:a", { conflicts: [report("old:x", "1")] }, 9000),
  ]);
  assert.equal(renderConflicts(rows), [
    "claude:b ↔ codex:a", "  repo/a b.js:3-6", "  repo/a b.js:8",
    "claude:b ↔ cursor:c", "  repo/a b.js:42",
  ].join("\n"));
});

test("ended sessions cannot keep conflicts alive in either direction", () => {
  const report = (peer) => ({ with: peer, files: [{ path: "file" }] });
  const live = lease("codex:a", { conflicts: [report("claude:b")] });
  for (const state of ["finished", "stopped", "crashed"]) {
    const ended = lease("claude:b", { state, conflicts: [report("codex:a")] });
    assert.equal(renderConflicts(agentRows([ended, live])), "No predicted conflicts.");
    assert.equal(renderConflicts(agentRows([ended])), "No predicted conflicts.");
    const resumed = lease("claude:b", { state: "working" }, 300);
    assert.equal(renderConflicts(agentRows([ended, live, resumed])), "claude:b ↔ codex:a\n  file");
  }
  assert.equal(renderConflicts(agentRows([live])), "claude:b ↔ codex:a\n  file");
});

test("conflicts ignore malformed reports and sanitize terminal text", () => {
  const view = (conflicts) => renderConflicts(agentRows([lease("codex:a", { conflicts })]));
  for (const invalid of [undefined, {}, [null, {}, { with: "codex:a", files: [{ path: "x" }] },
    { with: "peer", files: [null, {}, { path: 5 }] }]]) {
    assert.equal(view(invalid), "No predicted conflicts.");
  }
  const result = view([{ with: "other:\x1b[31mb", files: [{ path: "repo/x\nmemro_sk_example" }] }]);
  assert.doesNotMatch(result, /\x1b|memro_sk_/);
  assert.equal(result.split("\n").length, 2);
});

test("commands query one account snapshot and omit plans, probes and expired rows", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-board-"));
  const previous = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(new URL(url).pathname, "/coordination/active");
    const conflict = { changed_symbols: [], used_symbols: [], conflicts: [{ with: "peer:b", files: [{ path: "repo/main.js", lines: "12" }] }] };
    return Response.json({ claims: [lease("codex:live", conflict), lease("doctor:probe", conflict), { resource: "plans/x", session_id: "plan:temp" },
      { ...lease("codex:expired", conflict), expires_at: "2000-01-01T00:00:00Z" }] });
  });
  const output = [];
  t.mock.method(console, "log", (line) => output.push(line));
  for (const command of ["agents", "machines", "conflicts"]) await main([command, "--local", "--key", "fixture"]);
  await main(["agents", "--full", "--local", "--key", "fixture"]);
  assert.equal(fetch.mock.callCount(), 4);
  assert.doesNotMatch(output[0], /Symbols/);
  assert.match(output[3], /Symbols  0 changed/);
  assert.equal(output[2], "codex:live ↔ peer:b\n  repo/main.js:12");
  assert.match(output[0], /codex:live/);
  assert.match(output[1], /1 working/);
  assert.doesNotMatch(output.join(" "), /expired|doctor:|plan:temp/);
  fetch.mock.mockImplementation(async url => {
    if (new URL(url).pathname === "/coordination/active") return Response.json({
      claims: [lease("codex:live", { state:"idle", task:"Previous job" }), lease("codex:other", { state:"idle", task:"Older job" })],
    });
    assert.equal(new URL(url).search, "?state=running");
    return Response.json({ tasks: [{ state:"running", assignee:"codex:live", title:"Still testing" }] });
  });
  await main(["agents", "--local", "--key", "fixture"]);
  assert.match(output[4], /codex:live .*\n    Task  Still testing/);
  assert.match(output[4], /codex:other .*idle · last task done/);
  assert.doesNotMatch(output[4], /Previous job|Older job/);
  assert.equal(fetch.mock.callCount(), 6);
});

const account = { api: "https://board.invalid", key: "account" };
test("doctor posts a unique short lease, reads it from the account and releases through the writer", async () => {
  for (const enabled of [false, true]) {
    const calls = [], local = { enabled, port: 45123, token: "local" };
    let posted, reads = 0;
    const result = await probeBoard({ ...account, local, pause: async () => {}, fetchImpl: async (url, init) => {
      const target = new URL(url);
      calls.push({ target, init });
      if (target.pathname.endsWith("/claim")) {
        posted = JSON.parse(init.body);
        return Response.json({ granted: true });
      }
      if (target.pathname.endsWith("/release")) return Response.json({ released: true });
      return Response.json({ claims: enabled && ++reads === 1 ? [] : [posted] });
    } });
    assert.equal(result.ok, true);
    assert.match(posted.session_id, /^doctor:[\da-f-]{36}$/);
    assert.equal(posted.resource, "agents/" + posted.session_id);
    assert.equal(posted.ttl_seconds, 30);
    assert.equal(posted.status.machine, os.hostname());
    assert.equal(calls.length, enabled ? 4 : 3);
    for (const { target, init } of calls) {
      const localWrite = enabled && init.method === "POST";
      assert.equal(target.origin, localWrite ? "http://127.0.0.1:45123" : account.api);
      assert.equal(init.headers.Authorization, "Bearer " + (localWrite ? local.token : account.key));
      assert.equal(init.redirect, "error");
      assert.ok(init.signal instanceof AbortSignal);
      if (init.method === "GET") assert.equal(target.searchParams.get("resource"), posted.resource);
    }
    assert.equal(calls.at(-1).target.pathname, "/coordination/release");
    assert.equal(JSON.parse(calls.at(-1).init.body).session_id, posted.session_id);
  }
});

test("doctor does not mistake unrelated, rejected, stale or failed probes for delivery", async () => {
  for (const mode of ["wrong-host", "wrong-session", "released", "denied", "timeout", "offline", "cleanup"]) {
    let probe, releases = 0;
    const result = await probeBoard({ ...account, fetchImpl: async (url, init) => {
      if (url.endsWith("/claim")) {
        probe = JSON.parse(init.body);
        if (mode === "timeout") throw Error("untrusted error text");
        return Response.json({ granted: mode !== "denied" });
      }
      if (url.endsWith("/release")) {
        releases++;
        return new Response(null, { status: mode === "cleanup" ? 503 : 204 });
      }
      if (mode === "offline") throw Error("untrusted error text");
      if (mode === "wrong-host") probe.status.machine = "other.invalid";
      if (mode === "wrong-session") probe.session_id = "codex:other";
      if (mode === "released") probe.released_at = new Date().toISOString();
      return Response.json({ claims: [probe] });
    } });
    assert.equal(result.ok, false, mode);
    assert.doesNotMatch(result.message, /untrusted error text/);
    assert.equal(releases, mode === "denied" ? 0 : 1, mode);
    if (mode === "cleanup") assert.match(result.message, /Cleanup unconfirmed/);
  }
  assert.equal((await probeBoard({})).skipped, true);
});

test("the board names a verified identity and stays quiet about a declared one (ADR 0055)", () => {
  assert.match(renderAgents(agentRows([lease("codex:dock-1", { trust: "authenticated" })]), now), /codex:dock-1 · Codex · identity authenticated · working/);
  assert.match(renderAgents(agentRows([lease("codex:cloud", { trust: "isolated" })]), now), /identity isolated/);
  for (const trust of ["declared", "person", "made-up", undefined]) {
    assert.doesNotMatch(renderAgents(agentRows([lease("codex:s", { trust })]), now), /identity/);
  }
});

test("a newer tool step clears a wait, but an old step cannot clear a new request", () => {
  const since = new Date(now-1000).toISOString();
  const waiting = {state:"waiting_for_you",waiting_reason:"approval",state_since:since,now:"Running tests"};
  const view = ms => renderAgents(agentRows([lease("codex:agent",{...waiting,now_at:new Date(ms).toISOString()})]),now);
  assert.match(view(now),/working/);
  assert.doesNotMatch(view(now),/Waiting  approval|waiting for you/);
  assert.match(view(now-2000),/Waiting  approval/);
  assert.match(view(now-1000),/Waiting  approval/);
  assert.match(renderAgents(agentRows([lease("codex:agent",{state:"done"})]),now),/idle/);
});

test("a fresh local tool event supersedes an older waiting lease on the same machine",()=>{
  const machine=os.hostname();
  const row=lease("codex:wait",{state:"waiting_for_you",machine,waiting_reason:"approval",event_at_ms:now-5000});
  const view=(host,at)=>renderAgents(agentRows([row],()=>({at,status:{
    state:"working",machine:host,event_at_ms:at,task:"private-canary",
  }}),now),now);
  assert.match(view(machine,now),/working/);
  assert.doesNotMatch(view(machine,now),/approval|private-canary/);
  assert.match(view(machine,now-6000),/Waiting  approval/);
  assert.match(view("a-different-host",now),/Waiting  approval/);
});

test("a fresh coordinator heartbeat cannot make an old agent event current", () => {
  const view = renderAgents(agentRows([
    lease("codex:quiet", { event_at_ms: now - 45 * 60_000 }),
    lease("codex:idle", { state: "idle", workspace: { kind: "herdr", verified: false } }),
    lease("codex:future", { event_at_ms: now + 999999 }),
  ], () => ({}), now), now);
  assert.match(view, /codex:quiet.*working · stale 45m/);
  assert.match(view, /Last agent event 45m ago · heartbeat 1s ago/);
  assert.match(view, /herdr · unverified workspace, inbox only/);
  assert.match(view, /codex:future.*working · 1s ago/);
});
