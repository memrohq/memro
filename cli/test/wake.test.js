// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { tempDir } from "../test-support/temp.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";

process.env.HOME = tempDir("memro-wake-test-");
process.env.USERPROFILE = process.env.HOME;
const { send, wakeInHerdr, wakeInHerdrResult, wakeInApp } = await import("../src/cli.js");
const { discoverHerdr } = await import("../src/workspace.js");
const { herdrPaneForCodex, sessionOf } = await import("../src/hook.js");

/** A Memro API whose board has `to`'s status as `reason`. */
const board = (to, reason, structured) => {
  const match = String(reason || "").match(/\[(herdr|t3|orca) (?:\S+ )?([^\]@]+)@([^\]]+)\]/);
  const status = structured === false ? undefined : (structured || (match ? { machine: match[3], workspace: { kind: match[1], id: match[2], verified: true } } : undefined));
  globalThis.fetch = async () => new Response(JSON.stringify({ claims: reason ? [{ resource: `agents/${to}`, reason, status }] : [] }), { status: 200 });
};

/** A fake herdr: answers machine list and agent list, records prompts. */
const herdr = ({ machines = [], agents = {} } = {}) => {
  const calls = [];
  const run = (bin, args) => {
    calls.push(args);
    if (args[0] === "machine") return JSON.stringify(machines);
    if (args.at(-2) === "agent" && args.at(-1) === "list") {
      const key = args[0] === "--machine" || args[0] === "--session" ? args[1] : "local";
      if (!agents[key]) throw new Error("offline");
      return JSON.stringify({ id: "x", result: { type: "agent_list", agents: agents[key] } });
    }
    return "";
  };
  return { calls, run, prompts: () => calls.filter((a) => a.includes("prompt")) };
};

test("an idle agent in a herdr pane on this machine is prompted in its session", async () => {
  board("claude-code:aaa5f032", `idle · memro — x [/w@${os.hostname()}] [herdr main w1:p2@${os.hostname()}]`);
  const h = herdr({ agents: { main: [{ pane_id: "w1:p2", agent_session: { value: "aaa5f032-9c1e-4b7a" } }] } });
  assert.equal(await wakeInHerdr("http://api", "k", "claude-code:aaa5f032", h.run, () => true), true);
  assert.deepEqual(h.prompts().map((a) => a.slice(0, 5)), [["--session", "main", "agent", "prompt", "w1:p2"]]);
  assert.match(h.prompts()[0].at(-1), /Keep working on your current task/);
  assert.doesNotMatch(h.prompts()[0].at(-1), /then stop|abandon/i);
});

const uuid = "01a24732-f3cc-7442-9e6d-699c4e44c5c0";
for (const [tool, agent, value] of [
  ["codex", "codex", uuid], ["claude-code", "claude", "aaa5f032-9c1e-4b7a"],
  ["gemini-cli", "gemini", uuid], ["cursor", "cursor-agent", uuid],
  ["opencode", "opencode", "ses_1234567890abcdefgh"], ["vscode", "copilot", uuid],
  ["antigravity", "antigravity", uuid], ["windsurf", "windsurf", uuid],
]) {
  test(`Herdr matches ${tool} without inherited variables or a process table`, async () => {
    const to = sessionOf({ session_id: value }, tool);
    const row = { agent, agent_session: { value }, pane_id: "w4:p4", agent_status: "idle" };
    const h = herdr({ agents: { local: [row], default: [row] } });
    const { workspace } = discoverHerdr(to, "/Users/dev/project", { env: {}, run: h.run });
    assert.deepEqual(workspace, { kind: "herdr", id: row.pane_id, verified: true });
    board(to, `idle [herdr default w4:p4@${os.hostname()}]`, { workspace, machine: os.hostname() });
    assert.equal(await wakeInHerdr("http://api", "k", to, h.run, () => true), true);
    assert.deepEqual(h.prompts().map(args => args[4]), ["w4:p4"]);
  });
}

test("legacy hashed leases can be verified from live identity, never from a legacy pane alone", async () => {
  const to = sessionOf({ session_id: uuid }, "codex");
  const row = { agent: "codex", agent_session: { value: uuid }, pane_id: "w4:p4", agent_status: "idle" };
  for (const [rows, expected] of [
    [[row], true], [[row, { ...row, pane_id: "w4:p3" }], false],
    [[{ ...row, agent: "claude" }], false], [[{ ...row, agent_status: "working" }], false],
    [[{ ...row, agent_session: null }], false], [[{ ...row, agent_status: "blocked" }], false],
  ]) {
    board(to, `idle [C:/Dev/project@${os.hostname()}]`, false);
    const h = herdr({ agents: { default: rows } });
    assert.equal(await wakeInHerdr("http://api", "k", to, h.run, () => true), expected);
    assert.equal(h.prompts().length, Number(expected));
  }
});

test("remote native matches work in either direction and ambiguous profiles never receive a prompt", async () => {
  const to = sessionOf({ session_id: uuid }, "codex");
  const row = { agent: "codex", pane_id: "w4:p4", agent_session: { value: uuid } };
  for (const cwd of ["C:/Users/dev/project", "/Users/dev/project", "/home/dev/project"]) {
    board(to, `idle [${cwd}@other] [herdr default w4:p4@other]`);
    for (const duplicate of [false, true]) {
      const h = herdr({ machines: [{ id: "one" }, { id: "two" }],
        agents: { one: [row], two: [{ ...row, agent_session: duplicate ? row.agent_session : null }] } });
      assert.equal(await wakeInHerdr("http://api", "k", to, h.run, () => true), !duplicate);
      assert.deepEqual(h.prompts().map(args => args[1]), duplicate ? [] : ["one"]);
    }
  }
});

test("remote wake rechecks identity after discovery and never retries a failed submission", async () => {
  const to = sessionOf({ session_id: uuid }, "codex");
  board(to, "idle [/work@other] [herdr default w4:p4@other]");
  for (const changed of [true, false]) {
    let prompts = 0, lists = 0;
    const options = [];
    const run = (bin, args, opts) => {
      options.push(opts);
      if (args[0] === "machine") return JSON.stringify([{ id: "remote" }]);
      if (args.includes("prompt")) {
        prompts++;
        throw Error("connection lost after submission");
      }
      const value = ++lists === 2 && changed ? "unrelated" : uuid;
      return JSON.stringify({ agents: [{ agent: "codex", pane_id: "w4:p4", agent_session: { value } }] });
    };
    assert.equal(await wakeInHerdr("http://api", "k", to, run, () => true), false);
    assert.equal(lists, 2);
    assert.equal(prompts, Number(!changed));
    assert.ok(options.every((opts) => opts.windowsHide === true && opts.timeout > 0));
  }
});

test("Herdr lookup failure logs once per outage and does not block the hook", () => {
  let reports = 0, cached;
  const run = () => { throw Error("unavailable"); };
  for (const now of [0, 500, 2000]) {
    const result = discoverHerdr("codex:aaa5f032", "/tmp", { now, cached, env: {}, run, onUnavailable: () => reports++ });
    assert.equal(result.workspace.verified, false);
    cached = result.cache;
  }
  assert.equal(reports, 1);
});

test("a nested Codex cannot inherit its parent's process proof", () => {
  const row = { agent: "codex", pane_id: "w1:p1", terminal_id: "term", foreground_pid: 30, foreground_cwd: "/work" };
  for (const platform of ["darwin", "linux", "win32"]) {
    const run = (bin) => bin === "ps" ? "30 /bin/codex" : JSON.stringify({ agents: [row] });
    assert.equal(discoverHerdr("codex:aaa5f032", "/work", { platform, env: {}, parent: 31, run }).workspace.verified, false);
  }
});

test("process-info fallback binds the exact foreground parent, terminal and target OS directory", async () => {
  const to = "codex:aaa5f032";
  for (const [platform, cwd, live] of [
    ["win32", "C:/Dev/Repo", "c:\\DEV\\repo\\"], ["darwin", "/Users/dev/Repo", "/Users/dev/Repo/"],
    ["linux", "/home/dev/Repo", "/home/dev/Repo/"],
  ]) {
    let row = { agent: "codex", pane_id: "w4:p4", terminal_id: "term_a", cwd: live };
    let proc = { pid: 31, cwd: live };
    const prompts = [];
    const run = (bin, args, options) => {
      if (bin === "ps") {
        assert.ok(options.timeout <= 30);
        return "31 /bin/sh";
      }
      if (args.includes("prompt")) return prompts.push(args);
      if (args.includes("process-info")) {
        assert.deepEqual(args.slice(-2), ["--pane", "w4:p4"]);
        return JSON.stringify({ result: { process_info: { pane_id: row.pane_id, foreground_processes: [proc] } } });
      }
      return JSON.stringify({ result: { agents: [row] } });
    };
    const { workspace } = discoverHerdr(to, cwd, { env: {}, run, platform, parent: platform === "darwin" ? 41 : 31 });
    assert.equal(workspace.verified, true);
    assert.equal(workspace.pid, 31);
    board(to, `idle [herdr default w4:p4@${os.hostname()}]`, { workspace });
    const wake = () => wakeInHerdr("http://api", "k", to, run, () => true);
    assert.equal(await wake(), true);
    proc.cwd = platform === "win32" ? "D:/Dev/Repo" : live.toLowerCase();
    assert.equal(await wake(), false);
    proc = { pid: 32, cwd: live };
    assert.equal(await wake(), false);
    proc.pid = 31;
    row.terminal_id = "term_b";
    assert.equal(await wake(), false);
    row.terminal_id = "term_a";
    row.agent_session = { value: "bbbbbbbb-1234" };
    assert.equal(await wake(), false);
    assert.equal(prompts.length, 1);
  }
});

test("Codex without inherited HERDR env is discovered and woken by memro send", async () => {
  const to = "codex:aaa5f032";
  const cwd = path.resolve("/w/memro");
  const detectHerdr = () => JSON.stringify({ result: { agents: [
      { agent: "codex", pane_id: "w1:p7", terminal_id: "term", foreground_pid: 502, foreground_cwd: cwd },
    ] } });
  const detected = herdrPaneForCodex(to, cwd, { env: {}, parent: 502, run: detectHerdr });
  assert.deepEqual(detected.workspace, { kind: "herdr", id: "w1:p7", verified: true, source: "codex_ancestry", pid: 502, terminal_id: "term", cwd });
  const reason = `idle · memro — x [${cwd}@${os.hostname()}] [herdr default w1:p7@${os.hostname()}]`;
  board(to, reason, { machine: os.hostname(), workspace: detected.workspace });
  const h = herdr({ agents: {
    local: [{ agent: "codex", pane_id: "w1:p7", terminal_id: "term", foreground_pid: 502, foreground_cwd: cwd }],
    default: [{ agent: "codex", pane_id: "w1:p7", terminal_id: "term", foreground_pid: 502, foreground_cwd: cwd }],
  } });
  const logs = [];
  await send({ api: "http://api", key: "k", args: [to, "resume the task"] }, { run: h.run, has: () => true, log: (line) => logs.push(line) });
  assert.deepEqual(logs, [`Sent to ${to}, and woke it in its verified herdr workspace.`]);
  assert.deepEqual(h.prompts().map((args) => args.slice(0, 5)), [["--session", "default", "agent", "prompt", "w1:p7"]]);

  board(to, reason, { machine: os.hostname(), workspace: detected.workspace });
  const moved = herdr({ agents: { default: [{ agent: "codex", pane_id: "w1:p7", terminal_id: "term", foreground_pid: 502, foreground_cwd: "/other/project" }] } });
  const notWoken = [];
  await send({ api: "http://api", key: "k", args: [to, "resume the task"] }, { run: moved.run, has: () => true, log: (line) => notWoken.push(line) });
  assert.equal(moved.prompts().length, 0, "the fallback must not wake a pane after its foreground checkout changes");
  assert.match(notWoken[0], /^Queued:/);
});

test("on another machine it is found by its session id among herdr's saved machines", async () => {
  board("claude-code:aaa5f032", "idle · memro — x [C:/w@winpc] [herdr main w2:p3@winpc]");
  const h = herdr({
    machines: [{ id: "m-off", label: "old" }, { id: "m-mac", label: "mac" }, { id: "m-win", label: "win" }, { id: "m-dis", enabled: false }],
    agents: {
      "m-mac": [{ pane_id: "w1:p1", agent_session: { value: "11111111-2222" } }], // same pane id, another agent
      "m-win": [{ pane_id: "w2:p3", agent_session: { kind: "id", value: "aaa5f032-9c1e-4b7a" } }],
    },
  });
  assert.equal(await wakeInHerdr("http://api", "k", "claude-code:aaa5f032", h.run, () => true), true);
  assert.deepEqual(h.prompts().map((a) => a.slice(0, 5)), [["--machine", "m-win", "agent", "prompt", "w2:p3"]]);
  assert.ok(!h.calls.some((a) => a.includes("m-dis")), "disabled machines are skipped");
});

test("without herdr's integration (no session id), the pane is not trusted", async () => {
  board("claude-code:aaa5f032", "idle · memro — x [C:/Users/subal/memro@winpc] [herdr main w2:p3@winpc]");
  const h = herdr({
    machines: [{ id: "m-mac" }, { id: "m-win" }],
    agents: {
      "m-mac": [{ pane_id: "w1:p1", cwd: "/Users/freya" }], // same pane id, other folder
      "m-win": [{ pane_id: "w1:p1", cwd: "C:\\Users\\subal\\memro\\" }],
    },
  });
  assert.equal(await wakeInHerdr("http://api", "k", "claude-code:aaa5f032", h.run, () => true), false);
  assert.equal(h.prompts().length, 0);
});

test("Herdr wake requires a verified workspace ID and an exact matching session and pane", async () => {
  const h = herdr({ agents: { main: [{ pane_id: "w1:p2", agent_session: { value: "aaa5f032-9c1e-4b7a" } }] } });
  const reason = `idle · memro — x [/w@${os.hostname()}] [herdr main w1:p2@${os.hostname()}]`;
  for (const structured of [
    false,
    { machine: os.hostname(), workspace: { kind: "herdr", id: "w1:p1", verified: true } },
    { machine: os.hostname(), workspace: { kind: "herdr", id: "w1:p2", verified: false } },
  ]) {
    board("claude-code:aaa5f032", reason, structured);
    assert.equal(await wakeInHerdr("http://api", "k", "claude-code:aaa5f032", h.run, () => true), false);
  }
  assert.equal(h.prompts().length, 0, "unverified or mismatched pane metadata never wakes a guessed pane");
  board("claude-code:aaa5f032", reason, { machine: os.hostname(), workspace: { kind: "herdr", id: "w1:p2", verified: true } });
  const wrongSession = herdr({ agents: { main: [{ pane_id: "w1:p2", agent_session: { value: "aaa5f033-9c1e-4b7a" } }] } });
  assert.equal(await wakeInHerdr("http://api", "k", "claude-code:aaa5f032", wrongSession.run, () => true), false);
  assert.equal(wrongSession.prompts().length, 0);
  assert.match((await wakeInHerdrResult("http://api", "k", "claude-code:aaa5f032", wrongSession.run, () => true)).reason, /could not verify/);
});

test("nothing is prompted when the agent is busy, unknown, or herdr is missing", async () => {
  board("claude-code:aaa5f032", "working · memro — x [herdr main w2:p3@winpc]");
  assert.equal(await wakeInHerdr("http://api", "k", "claude-code:aaa5f032", herdr().run, () => true), false);
  board("claude-code:aaa5f032", "idle · memro — x [herdr main w2:p3@winpc]");
  const h = herdr({ machines: [{ id: "m-win" }], agents: { "m-win": [{ pane_id: "w1:p1", agent_session: { value: "bbbbbbbb" } }] } });
  assert.equal(await wakeInHerdr("http://api", "k", "claude-code:aaa5f032", h.run, () => true), false);
  assert.equal(h.prompts().length, 0);
  assert.equal(await wakeInHerdr("http://api", "k", "claude-code:aaa5f032", herdr().run, () => false), false);
  board("claude-code:aaa5f032", "idle · memro — x [/w@h]"); // not in herdr
  assert.equal(await wakeInHerdr("http://api", "k", "claude-code:aaa5f032", herdr().run, () => true), false);
});

test("an idle agent in a T3 Code thread on this machine gets the wake as its next turn", async () => {
  const calls = [];
  const run = (bin, args) => { calls.push([bin, ...args.slice(0, 3)]); return ""; };
  board("claude-code:bbb5f032", `idle · shop — x [/w@${os.hostname()}] [t3 mcp:0824@${os.hostname()}]`);
  assert.equal(await wakeInApp("http://api", "k", "claude-code:bbb5f032", run, () => true), "T3 Code thread");
  assert.equal(await wakeInApp("http://api", "k", "claude-code:bbb5f032", run, () => false), "", "no T3 installed");
  // `npx t3` installs T3 under ~/.t3 without putting it on PATH: the newest version is used.
  for (const v of ["0.1.9", "0.1.13"]) {
    fs.mkdirSync(path.join(os.homedir(), ".t3", "runtime", "versions", v), { recursive: true });
    fs.writeFileSync(path.join(os.homedir(), ".t3", "runtime", "versions", v, process.platform === "win32" ? "t3.exe" : "t3"), "");
  }
  assert.equal(await wakeInApp("http://api", "k", "claude-code:bbb5f032", run, () => false), "T3 Code thread");
  assert.deepEqual(calls.map((c) => c[0].includes("0.1.13") ? "installed" : c[0]), ["t3", "installed"]);
  // Working, on another machine, or not in T3: left to its inbox.
  board("claude-code:bbb5f032", `working · shop — x [/w@${os.hostname()}] [t3 mcp:0824@${os.hostname()}]`);
  assert.equal(await wakeInApp("http://api", "k", "claude-code:bbb5f032", run, () => true), "");
  board("claude-code:bbb5f032", "idle · shop — x [/w@elsewhere] [t3 mcp:0824@elsewhere]");
  assert.equal(await wakeInApp("http://api", "k", "claude-code:bbb5f032", run, () => true), "");
  board("claude-code:bbb5f032", `idle · shop — x [/w@${os.hostname()}]`);
  assert.equal(await wakeInApp("http://api", "k", "claude-code:bbb5f032", run, () => true), "");
  assert.equal(calls.length, 2);
});

test("a sender's own paired server cannot redirect a local Orca wake", async (t) => {
  process.env.ORCA_ENVIRONMENT = "another-server";
  t.after(() => { delete process.env.ORCA_ENVIRONMENT; });
  const to = "codex:abcd1234";
  const calls = [];
  const run = (_bin, args) => calls.push(args);
  board(to, `idle [orca term_1@${os.hostname()}]`);
  assert.equal(await wakeInApp("http://api", "k", to, run, (bin) => bin !== "orca.cmd"), "Orca terminal");
  assert.deepEqual(calls[0].slice(-2), ["--environment", "local"]);
  board(to, "idle [orca term_1@another-machine]");
  assert.equal(await wakeInApp("http://api", "k", to, run, () => true), "");
  assert.equal(calls.length, 1, "another machine needs an explicit paired destination");
});

test("an idle agent in an Orca terminal on this machine is prompted through Orca's CLI", async () => {
  const calls = [];
  const run = (bin, args) => { calls.push([bin, ...args]); return ""; };
  const cli = process.platform === "linux" ? "orca-ide" : "orca";
  board("claude-code:ccc5f032", `idle · shop — x [/w@${os.hostname()}] [orca term_7@${os.hostname()}]`);
  if (process.platform === "win32") {
    assert.equal(await wakeInApp("http://api", "k", "claude-code:ccc5f032", run, (b) => b === "orca.cmd"), "Orca terminal");
    assert.equal(path.basename(calls[0][0]).toLowerCase(), "cmd.exe");
    assert.match(calls[0][4], /orca\.cmd/);
    board("claude-code:ccc5f032", `idle · shop — x [/w@${os.hostname()}] [orca term_7&bad@${os.hostname()}]`);
    assert.equal(await wakeInApp("http://api", "k", "claude-code:ccc5f032", run, () => true), "");
    return;
  }
  assert.equal(await wakeInApp("http://api", "k", "claude-code:ccc5f032", run, (b) => b === cli), "Orca terminal");
  assert.deepEqual(calls[0].slice(0, 4), [cli, "terminal", "send", "--terminal"]);
  assert.equal(calls[0][4], "term_7");
  assert.deepEqual([calls[0][5], calls[0][7]], ["--text", "--enter"]);
  board("claude-code:ccc5f032", `working · shop — x [/w@${os.hostname()}] [orca term_7@${os.hostname()}]`);
  assert.equal(await wakeInApp("http://api", "k", "claude-code:ccc5f032", run, () => true), "");
});

test("done and finished Herdr turns are idle only while the session is live",async()=>{
  const to="claude-code:aaa5f032";
  const reason = state => state+" [herdr main w1:p2@"+os.hostname()+"]";
  for (const state of ["idle","done","finished","working","blocked","unknown"]) {
    board(to,reason("idle"));
    const h=herdr({agents:{main:[{pane_id:"w1:p2",agent_session:{value:"aaa5f032-9c1e-4b7a"},agent_status:state}]}});
    assert.equal(await wakeInHerdr("http://api","k",to,h.run,()=>true),["idle","done","finished"].includes(state));
    board(to,reason("finished"));
    assert.equal(await wakeInHerdr("http://api","k",to,h.run,()=>true),false);
  }
});
