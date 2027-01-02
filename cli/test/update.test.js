// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "../src/child.js";
import { HOOK_FILE } from "../src/clients.js";
import { readHookVersion } from "../src/hook-version.js";
import { localFile } from "../src/local.js";
import { updateCommand } from "../src/update.js";
import { updateCacheFile } from "../src/update-check.js";
import { tempDir } from "../test-support/temp.js";

const cli = fileURLToPath(new URL("../bin/memro.js", import.meta.url));
const oldBuild = "0.1.22+aaaaaaaaaaaa";
const patch = "0.1.24+178cd4753923";
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data));

function setup(t) {
  const home = tempDir("memro CLI update ");
  const previous = { ...process.env };
  process.env.MEMRO_HOME = home;
  delete process.env.MEMRO_DISABLE_AUTO_UPDATE;
  delete process.env.MEMRO_AUTO_UPDATE;
  t.after(() => {
    for (const key of ["MEMRO_HOME", "MEMRO_DISABLE_AUTO_UPDATE", "MEMRO_AUTO_UPDATE"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const root = path.join(home, "global packages");
  const dir = path.join(root, "memro-cli");
  const stamp = path.join(path.dirname(HOOK_FILE()), "hook-version.json");
  function hooks(hook) {
    fs.mkdirSync(path.dirname(stamp), { recursive: true });
    fs.writeFileSync(HOOK_FILE(), "existing hook");
    write(stamp, { hook });
  }
  function install(version) {
    fs.mkdirSync(dir, { recursive: true });
    write(path.join(dir, "package.json"), { name: "memro-cli", type: "module", version });
  }
  const calls = [], lines = [];
  function run(flags = [], { latest = "0.1.24", apply = install, current = "0.1.22" } = {}) {
    updateCommand(["update", ...flags], current, {
      npm(args) {
        calls.push(args);
        if (args[0] === "root") return root;
        if (args[0] === "view") return JSON.stringify(latest);
        assert.equal(args[0], "install");
        apply(latest);
      },
      out: line => lines.push(line),
    });
    return lines.join("\n");
  }
  return { home, root, dir, stamp, hooks, install, calls, run };
}

test("--version and -v use only local metadata and bypass automatic hook installation", (t) => {
  const { home, hooks } = setup(t);
  const version = flag => execFileSync(process.execPath, [cli, flag], { encoding: "utf8",
    env: { ...process.env, PATH: "", MEMRO_API_URL: "invalid" } });
  assert.match(version("-v"), /Hooks +not installed\nCoordinator +off/);
  assert.deepEqual(fs.readdirSync(home), []);
  hooks(oldBuild);
  write(localFile(), { enabled: true, coordinator_hook: oldBuild, pid: 123, token: "private" });
  write(updateCacheFile(), { latest: "999.0.1", checked_at: 42 });
  const output = version("--version");
  assert.match(output, /^Memro CLI +\d+\.\d+\.\d+/);
  assert.ok(output.includes("Hooks        " + oldBuild));
  assert.ok(output.includes("Coordinator  " + oldBuild + " (last reported)"));
  assert.match(output, /999\.0\.1.*last checked[\s\S]+npx memro-cli@latest doctor/);
  assert.doesNotMatch(output, /private/);
  assert.equal(readHookVersion(), oldBuild);
  assert.deepEqual(JSON.parse(fs.readFileSync(updateCacheFile())), { latest: "999.0.1", checked_at: 42 });
  write(localFile(), { enabled: true, pid: 123, coordinator_hook: "private" });
  write(updateCacheFile(), { latest: "private" });
  assert.doesNotMatch(version("--version"), /private/);
});

test("update --check queries npm even with a warm cache and leaves installs alone", (t) => {
  const { hooks, install, calls, run } = setup(t);
  hooks(oldBuild);
  install("0.1.20");
  write(updateCacheFile(), { latest: "0.1.21", checked_at: Date.now() });
  assert.match(run(["--check"]), /0\.1\.24[\s\S]+Global CLI +0\.1\.20/);
  assert.deepEqual(calls.map(a => a[0]), ["root", "view"]);
  assert.ok(calls[1].includes("--prefer-online"));
  assert.equal(readHookVersion(), oldBuild);
});

test("update pins the checked release and refreshes from its files in a fresh process", (t) => {
  const { dir, hooks, install, calls, run } = setup(t);
  hooks(oldBuild);
  install("0.1.22");
  const original = { enabled: true, pid: 123, token: "private", coordinator_hook: oldBuild };
  write(localFile(), original);
  const output = run([], { latest: "1.2.3", apply(version) {
    install(version);
    fs.cpSync(fileURLToPath(new URL("../src", import.meta.url)), path.join(dir, "src"), { recursive: true });
    fs.appendFileSync(path.join(dir, "src", "hook.js"), "\n// new runtime\n");
  } });
  assert.equal(calls[2][1], "memro-cli@1.2.3");
  assert.ok(calls[2].includes("--ignore-scripts"));
  assert.match(readHookVersion(), /^1\.2\.3\+/);
  assert.match(fs.readFileSync(HOOK_FILE(), "utf8"), /new runtime/);
  assert.deepEqual(JSON.parse(fs.readFileSync(localFile())), original);
  assert.match(output, /updated from 0\.1\.22/);
  assert.match(output, /reloads when idle/);
  assert.doesNotMatch(output, /private/);
});

test("a global update keeps a same-version Windows patch and never re-registers clients", (t) => {
  const { hooks, install, run, calls } = setup(t);
  hooks(patch);
  install("0.1.22");
  run();
  assert.equal(readHookVersion(), patch);
  assert.equal(fs.readFileSync(HOOK_FILE(), "utf8"), "existing hook");
  assert.match(run(), /up to date/);
  assert.equal(calls.filter(a => a[0] === "install").length, 1);
});

test("npx can install a missing global CLI without creating a new hook installation", (t) => {
  const { run } = setup(t);
  assert.match(run([], { current: "0.1.24" }), /0\.1\.24 \(installed\)/);
  assert.equal(fs.existsSync(HOOK_FILE()), false);
});

test("never downgrade a newer global CLI or install an unverified version", (t) => {
  const { hooks, install, run, calls } = setup(t);
  hooks(patch);
  install("1.0.0");
  assert.match(run(), /Keeping the newer CLI/);
  for (const latest of ["0.1.25-beta.1", "1.0.0 && bad", ["1.0.0"], null]) {
    assert.throws(() => run([], { latest }), /stable memro-cli/);
  }
  assert.ok(!calls.some(a => a[0] === "install"));
  assert.equal(readHookVersion(), patch);
});

test("offline and invalid requests do not invoke npm, and hook opt-outs survive an explicit CLI update", (t) => {
  const { hooks, run, calls } = setup(t);
  hooks(oldBuild);
  write(path.join(path.dirname(localFile()), "credentials.json"), { mode: "local" });
  write(localFile(), { enabled: true, auto_update_hooks: false });
  assert.throws(() => run(["--offline"]), /Usage/);
  assert.throws(() => run(["--check"]), /--check --yes/);
  assert.throws(() => run(), /Offline mode/);
  assert.equal(calls.length, 0);
  assert.match(run(["--yes"]), /automatic updates off/);
  assert.equal(readHookVersion(), oldBuild);
});

test("a failed or unverifiable npm install never replaces the runtime", (t) => {
  const { hooks, install, run } = setup(t);
  hooks(oldBuild);
  install("0.1.22");
  assert.throws(() => run([], { apply() { throw Error("npm failed"); } }), /npm failed/);
  assert.throws(() => run([], { apply() {} }), /Could not verify/);
  assert.equal(readHookVersion(), oldBuild);
});

test("report a partial update if the installed helper cannot refresh an older hook", (t) => {
  const { hooks, run, dir, install } = setup(t);
  hooks(oldBuild);
  install("0.1.22");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "update-runtime.js"), "// failed install");
  assert.throws(() => run(), /hooks could not be upgraded/);
  assert.equal(readHookVersion(), oldBuild);
});
