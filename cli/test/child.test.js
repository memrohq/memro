// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

function* scripts(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.isSymbolicLink()) continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* scripts(file);
    else if (/\.[cm]?[jt]s$/.test(entry.name)) yield file;
  }
}

test("all CLI and test process launches use the hidden child module", () => {
  for (const file of scripts(root)) {
    const name = path.relative(root, file).split(path.sep).join("/");
    if (name === "src/child.js") continue;
    let source = fs.readFileSync(file, "utf8");
    // These standalone scripts run outside the package and cannot import it.
    if (name === "src/opencode-plugin.js" || name === "test/land.test.js") {
      const calls = name === "src/opencode-plugin.js"
        ? source.match(/\bspawn\s*\([^\n]+/g)
        : source.split('require("child_process");').at(-1).split("\n}")[0].match(/\bexecFileSync\s*\([^\n]+/g);
      assert.equal(calls?.length, 1, name);
      assert.match(calls[0], /windowsHide:\s*true\s*}\s*\)/, name);
      source = source.replace(name === "src/opencode-plugin.js"
        ? 'import { spawn } from "node:child_process";' : 'require("child_process");', "");
    }
    // Observing the diagnostics channel imports no process launcher.
    if (name === "test-support/coordinator.js") source = source.replace('channel("child_process")', "");
    if (name === "test/child.test.js") continue; // import literals in this lint
    assert.doesNotMatch(source, /["'](?:node:)?child_process["']/, name + " must use src/child.js");
  }
});

test("all four wrappers preserve arguments and force windowsHide, including callback and shell overloads", async (t) => {
  const builtin = (await import("node:child_process")).default;
  for (const name of ["execFile", "execFileSync", "spawn", "spawnSync"]) {
    t.mock.method(builtin, name, (...args) => args);
  }
  const api = await import("../src/child.js?options");
  const callback = () => {};
  for (const name of ["execFile", "execFileSync", "spawn", "spawnSync"]) {
    const opts = { cwd: "C:\\Work Dir", windowsHide: false };
    const args = api[name]("git", ["status"], opts);
    assert.deepEqual(args.slice(0, 3), ["git", ["status"], { cwd: opts.cwd, windowsHide: true }]);
    assert.equal(opts.windowsHide, false);
    assert.equal(api[name]("git", ["status"])[2].windowsHide, true);
  }
  assert.deepEqual(api.execFile("open", ["url"], callback), ["open", ["url"], { windowsHide: true }, callback]);
  assert.deepEqual(api.spawnSync("npm test", { shell: true }), ["npm test", [], { shell: true, windowsHide: true }]);
});

test("a failed scan waits for the other Git child to close before removing its index", async (t) => {
  const child = (await import("node:child_process")).default;
  const { predictLocalPair } = await import("../src/conflicts.js");
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "memro-child-index-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10 }));
  fs.writeFileSync(path.join(cwd, "index"), "test index");
  const missing = path.join(cwd, "missing");
  let failFirst, reportError, index;
  const writer = new EventEmitter();
  let writerClosed = false;
  writer.once("close", () => { writerClosed = true; });
  // A pending asynchronous removal can leave files visible after rm starts.
  const cleanupAfterClose = [];
  const remove = fs.promises.rm;
  t.mock.method(fs.promises, "rm", (dir, options) => {
    if (index && dir === path.dirname(index)) cleanupAfterClose.push(writerClosed);
    return remove(dir, options);
  });
  let ready;
  const writing = new Promise(resolve => { ready = resolve; });
  t.mock.method(child, "execFile", (cmd, args, options, callback) => {
    if (options.cwd === missing) {
      const proc = new EventEmitter();
      failFirst = () => {
        callback(new Error("first snapshot failed"));
        proc.emit("close", 1);
      };
      return proc;
    }
    if (args[0] === "rev-parse") {
      const proc = new EventEmitter();
      queueMicrotask(() => {
        callback(null, `head\ntree\n${cwd}\nindex\n`);
        proc.emit("close", 0);
      });
      return proc;
    }
    assert.equal(cmd, "git");
    assert.equal(args[0], "add");
    index = options.env.GIT_INDEX_FILE;
    fs.writeFileSync(index + ".lock", "");
    reportError = () => callback(new Error("second snapshot failed"));
    ready();
    return writer;
  });

  let settled = false;
  const pair = predictLocalPair({ cwd, root: cwd, firstRoot: missing, secondRoot: cwd })
    .finally(() => { settled = true; });
  const failed = assert.rejects(pair, /first snapshot failed/);
  await writing;
  failFirst();
  reportError(); // execFile can report an error before the child's close event.
  await new Promise(resolve => setImmediate(resolve));
  const early = settled;
  const held = fs.existsSync(index) && fs.existsSync(index + ".lock");
  writer.emit("close", 1);
  await failed;
  assert.equal(early, false, "the caller must await both snapshots");
  assert.deepEqual(cleanupAfterClose, [true], "cleanup must start after Git closes");
  assert.equal(held, true, "Git still owns the temporary files before close");
  assert.equal(fs.existsSync(index), false);
  assert.equal(fs.existsSync(index + ".lock"), false);
  assert.equal(fs.existsSync(path.dirname(index)), false, "a late writer cannot recreate the index");
});

test("resolution teardown waits for each detached symbol writer's close event", async t => {
  const child = (await import("node:child_process")).default;
  const { symbolStatus, drainSymbolScans } = await import("../src/symbol-status.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-symbol-close-"));
  const before = process.env.MEMRO_HOME;
  process.env.MEMRO_HOME = home;
  t.after(() => {
    if (before === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = before;
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  });
  const writers = [];
  t.mock.method(child.ChildProcess.prototype, "spawn", function () {
    this.ref = () => { this.attached = true; };
    this.unref = () => { this.attached = false; };
    writers.push(this);
    return 0;
  });
  for (const ch of ["a", "b"]) {
    symbolStatus({ cwd: home, shared: true, mergeBase: "0".repeat(40), head: ch.repeat(40) });
  }
  assert.deepEqual(writers.map(w => w.attached), [false, false]);
  let drained = false;
  const done = drainSymbolScans().then(() => { drained = true; });
  assert.deepEqual(writers.map(w => w.attached), [true, true]);
  writers[0].emit("close", 0);
  writers[1].emit("exit", 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  writers[1].emit("close", 0);
  await done;
  await drainSymbolScans();
});
