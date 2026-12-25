// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "../src/child.js";
import { HOOK_TARGETS } from "../src/clients.js";
import { generate, render } from "../scripts/support.mjs";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "support reports "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (os, change = () => {}) => {
    const results = Object.fromEntries(Object.keys(HOOK_TARGETS).map(id => [id, {
      status: true, file_claims: true, conflict_warnings: true, pr_events: true,
      git_guard_warnings: true, wake: true, remote_control: false,
    }]));
    const report = { os, results };
    change(report);
    fs.writeFileSync(path.join(dir, os + ".json"), JSON.stringify(report));
  };
  write("windows");
  write("linux");
  return { dir, write, file: path.join(dir, "support.md") };
}

test("generate independent OS columns and reject documentation drift", t => {
  const { dir, write, file } = fixture(t);
  write("linux", ({ results }) => { results.codex.wake = false; });
  generate(dir, {}, file);
  const doc = fs.readFileSync(file, "utf8");
  assert.equal(doc.match(/\| Guarantee \|/g).length, 8);
  assert.equal(doc.match(/unverified, needs a live client check/g).length, 2);
  assert.match(doc, /## Codex[^#]*Wake \| Verified pane \| No \| Not run on PRs/);
  fs.writeFileSync(file, doc.replaceAll("\n", "\r\n"));
  generate(dir, { check: true }, file);
  write("linux");
  assert.throws(() => generate(dir, { check: true }, file), /stale/);
});

test("main requires a real Mac report and compares every guarantee", t => {
  const { dir, write } = fixture(t);
  assert.throws(() => render(dir, { main: true }), /macos.json/);
  write("macos");
  assert.equal(render(dir, { main: true }), render(dir));
  assert.match(render(dir), /event fixtures. No live clients were tested/);
  write("macos", ({ results }) => { results.windsurf.status = false; });
  assert.throws(() => render(dir, { main: true }), /windsurf\/status/);
});

test("missing adapters, wrong OS and nonboolean outcomes cannot silently pass", t => {
  const { dir, write } = fixture(t);
  write("windows", r => { delete r.results.vscode; });
  assert.throws(() => render(dir), /fields/);
  write("windows", r => { r.os = "linux"; });
  assert.throws(() => render(dir), /Wrong OS/);
  write("windows", r => { r.results.cursor.pr_events = "true"; });
  assert.throws(() => render(dir), /Invalid outcome/);
  write("windows", r => { delete r.results.cursor.wake; });
  assert.throws(() => render(dir), /fields/);
});

test("the CI command exits nonzero with instructions when an artifact is missing", t => {
  const { dir } = fixture(t);
  fs.unlinkSync(path.join(dir, "linux.json"));
  const script = fileURLToPath(new URL("../scripts/support.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, dir, "--check"], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /linux.json/);
  assert.match(result.stderr, /Regenerate with node cli\/scripts\/support.mjs/);
});
