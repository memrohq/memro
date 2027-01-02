// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "../src/child.js";
import { fileURLToPath } from "node:url";
import { tempDir } from "../test-support/temp.js";
import { offerShortCommand } from "../src/update.js";
import { cliCommand } from "../src/workspace.js";
import { renderMachines } from "../src/board.js";
import { probeBoard } from "../src/doctor.js";

const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
const hint = "For the short command: npm install -g memro-cli";
const windows = process.platform === "win32";

function setup(t) {
  const home = tempDir("memro-short-command-");
  const prefix = path.join(home, "npm prefix");
  const bin = windows ? prefix : path.join(prefix, "bin");
  const root = path.join(prefix, windows ? "" : "lib", "node_modules");
  const shim = path.join(home, "_npx", "temp", "node_modules", ".bin");
  for (const dir of [bin, root, shim]) fs.mkdirSync(dir, { recursive: true });
  const put = (where, name = "memro") =>
    fs.writeFileSync(path.join(where, name + (windows ? ".cmd" : "")), "", { mode: 0o755 });
  put(shim);
  const previous = process.env;
  process.env = { HOME: home, USERPROFILE: home, MEMRO_HOME: home, CODEX_HOME: path.join(home, ".codex"),
    PATH: [shim, bin].join(path.delimiter), npm_config_prefix: prefix, npm_config_offline: "true",
    MEMRO_KEYCHAIN: "off", MEMRO_NO_UPDATE_CHECK: "1", MEMRO_DISABLE_AUTO_UPDATE: "1", MEMRO_LOCAL_PORT: "0",
    NO_COLOR: "1", ...(windows ? { SystemRoot: previous.SystemRoot, PATHEXT: ".EXE;.CMD;.BAT" } : {}) };
  t.after(() => { process.env = previous; });
  const lines = [], calls = [];
  function npm(args) {
    calls.push(args);
    if (args[0] === "root") return root;
    if (args[0] === "view") return '"1.2.3"';
    assert.equal(args[0], "install");
    const dir = path.join(root, "memro-cli");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "memro-cli", version: "1.2.3" }));
    put(bin);
  }
  const offer = opts => offerShortCommand("1.2.2", {
    interactive: true, choose: () => assert.fail("unexpected prompt"), npm, out: line => lines.push(line), ...opts,
  });
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: home, env: process.env, encoding: "utf8", timeout: 15000,
  });
  return { bin, put, offer, calls, lines, run, home, root };
}

test("a temporary npx shim doesn't count, and no, cancel and unattended setup never touch npm", async t => {
  const { offer, calls, lines } = setup(t);
  assert.equal(cliCommand(), "npx memro-cli");
  await offer({ interactive: false });
  await offer({ choose: (items, { title }) => {
    assert.match(title, /Install the short memro command from npm/);
    assert.equal(items[0].value, "skip");
    return items[0];
  } });
  await offer({ choose: () => null });
  assert.deepEqual(lines, [hint, hint, hint]);
  assert.deepEqual(calls, []);
});

test("only explicit consent uses update's verified, pinned install, then the offer disappears", async t => {
  const { offer, calls, lines, home } = setup(t);
  fs.mkdirSync(path.join(home, ".memro"));
  fs.writeFileSync(path.join(home, ".memro", "credentials.json"), '{"mode":"local"}');
  await offer({ choose: items => items.find(item => item.value === "install") });
  assert.deepEqual(calls.map(args => args[0]), ["root", "view", "install"]);
  assert.equal(calls[2][1], "memro-cli@1.2.3");
  assert.ok(calls[2].includes("--ignore-scripts"));
  assert.equal(cliCommand(), "memro");
  assert.match(lines.at(-1), /memro agents/);
  const count = lines.length;
  await offer();
  assert.equal(lines.length, count);
  assert.equal(calls.length, 3);
});

test("a failed install leaves setup usable and never retries with elevated permissions", async t => {
  const { offer, lines } = setup(t);
  let attempts = 0;
  await offer({ choose: () => ({ value: "install" }), npm: () => {
    attempts++;
    throw Error("npm denied the global install.");
  } });
  assert.equal(attempts, 1);
  assert.match(lines.join(" "), /denied.*keep using npx memro-cli/);
  assert.doesNotMatch(lines.join(" "), /sudo|Ready/);
});

test("connect with piped input or --yes only prints a hint, and an installed command suppresses it", t => {
  const { run, bin, put, root } = setup(t);
  const args = ["connect", "--offline", "--client", "codex", "--no-instructions", "--no-hooks"];
  for (const options of [[], ["--yes"]]) {
    const result = run(...args, ...options);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Configuration verified/);
    assert.equal(result.stdout.split(hint).length, 2);
    assert.doesNotMatch(result.stdout, /Install the short memro command|Installing memro-cli/);
    assert.deepEqual(fs.readdirSync(root), []);
  }
  put(bin);
  const installed = run(...args);
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(!installed.stdout.includes(hint));
});

test("help, board, task and doctor follow PATH, independently of memro-blood", async t => {
  const { bin, put, run } = setup(t);
  put(bin, "memro-blood");
  for (const cmd of ["npx memro-cli", "memro"]) {
    if (cmd === "memro") put(bin);
    const help = run("--help");
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /npm install -g memro-cli\s+memro connect[\s\S]+npx memro-cli@latest connect/);
    const usage = help.stdout.split("\nUsage\n")[1];
    for (const name of ["task list", "board", "doctor", "agents", "update"]) {
      assert.ok(usage.includes("  " + cmd + " " + name), name);
    }
    assert.equal((await probeBoard({})).message, "No account key to check. Run " + cmd + " connect.");
    const row = ["tester", { status: { resource: "agents/tester", status: { state: "working" } }, files: [] }];
    assert.ok(renderMachines([row], Date.now(), "1.0.0").includes("run " + cmd + " connect there"));
    assert.ok(run("update", "--help").stdout.startsWith("Usage: " + cmd + " update"));
  }
});

test("a verified interactive connect asks separately, with Keep using npx selected by default", t => {
  const { home, root, bin, put } = setup(t);
  // Exercise the actual picker. Simulate pressing Enter without touching a real terminal.
  const code = `
    process.stdin.isTTY = process.stdout.isTTY = true;
    process.stdout.columns = 100;
    process.stdin.setRawMode = on => {
      if (on) queueMicrotask(() => process.stdin.emit("keypress", "", { name: "return" }));
    };
    const flags = process.argv.splice(1);
    const { main } = await import(${JSON.stringify(new URL("../src/cli.js", import.meta.url).href)});
    await main(["connect", "--offline", "--client", "codex", "--no-instructions", "--no-hooks", ...flags]);
  `;
  const run = (...flags) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code, "--", ...flags],
      { cwd: home, env: process.env, encoding: "utf8", timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const prompt = /Install the short memro command from npm/;
  const declined = run();
  assert.match(declined, prompt);
  assert.ok(declined.includes(hint));
  const unattended = run("--yes");
  assert.doesNotMatch(unattended, prompt);
  assert.ok(unattended.includes(hint));
  assert.deepEqual(fs.readdirSync(root), []);
  put(bin);
  const installed = run();
  assert.doesNotMatch(installed, prompt);
  assert.ok(!installed.includes(hint));
});
