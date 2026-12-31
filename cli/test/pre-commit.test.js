// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "../src/child.js";
import { resourceFor } from "../src/hook.js";
import { checkStaged } from "../src/pre-commit.js";

const session = "codex:fixture";
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "memro-index-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 8 }));
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=disabled", ...args], { cwd });
  const write = (file, text) => fs.writeFileSync(path.join(cwd, file), text);
  git("init", "-q", "-b", "main");
  fs.mkdirSync(path.join(cwd, ".memro"));
  write(".memro/rules.md", "- Never use `eval`\n");
  write("source file", "old\n");
  git("add", ".");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const claim = (file, extra) => ({ resource: resourceFor(file, cwd), session_id: session, expires_at: new Date(Date.now()+60000).toISOString(), ...extra });
  return { git, write, claim, check: claims => checkStaged({ cwd, session, claims }) };
}

test("checks staged additions against indexed rules despite unstaged edits", t => {
  const { git, write, claim, check } = fixture(t);
  write("source file", "eval(input)\n");
  git("add", "source file");
  write("source file", "safe\n");
  write(".memro/rules.md", "");
  assert.match(check([claim("source file")]).join(" "), /eval/);
  git("add", "source file");
  assert.deepEqual(check([claim("source file")]), []);
});

test("both names of a rename need live local claims from this session", t => {
  const { git, claim, check } = fixture(t);
  git("mv", "source file", "next");
  for (const extra of [{ session_id: "other" }, { expires_at: new Date(0).toISOString() }, { machine: "remote" }]) {
    assert.match(check([claim("next"), claim("source file", extra)]).join(" "), /source file/);
  }
  assert.deepEqual(check([claim("source file"), claim("next")]), []);
});

test("a directory hold covers its files but no sibling prefixes", t => {
  const { git, write, claim, check } = fixture(t);
  write("next", "new");
  git("add", "next");
  assert.equal(check([claim("n")]).length, 1);
  assert.deepEqual(check([claim("next")]), []);
});
