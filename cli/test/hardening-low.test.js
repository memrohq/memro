// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../test-support/workspace-env.js";

const { printable } = await import("../src/cli.js");
const { backupOnce, writeFileSafely } = await import("../src/clients.js");
const { coordinatorProven, handoffNote } = await import("../src/hook.js");

test("server text loses terminal escapes but keeps its lines", () => {
  assert.equal(printable("a\x1b[2Jb\x1b]0;title\x07c\nd\te"), "abc\nd\te");
});

test("config backups never follow a planted symlink", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-backup-"));
  const file = path.join(dir, ".mcp.json");
  const outside = path.join(dir, "outside-target");
  fs.writeFileSync(file, "{}");
  fs.symlinkSync(outside, `${file}.memro-backup`); // dangling, pointing elsewhere
  backupOnce(file);
  assert.equal(fs.existsSync(outside), false, "nothing written through the link");
  const linked = path.join(dir, "linked.json");
  fs.writeFileSync(path.join(dir, "secret"), "SECRET");
  fs.symlinkSync(path.join(dir, "secret"), linked);
  writeFileSafely(linked, "{}\n");
  assert.equal(fs.existsSync(`${linked}.memro-backup`), false, "a symlinked config isn't copied into the project");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the hook sends its token only to a coordinator that proves it holds it", () => {
  const proof = createHmac("sha256", "tok").update("n1").digest("hex");
  assert.equal(coordinatorProven({ proof }, "tok", "n1", 0), true);
  assert.equal(coordinatorProven({ proof: "nope" }, "tok", "n1", process.pid), false);
  assert.equal(coordinatorProven({ ok: true }, "tok", "n1", 2 ** 22 + 12345), false, "an old reply needs its process alive");
});

test("handoff notes are redacted before they leave the machine", () => {
  assert.doesNotMatch(handoffNote("codex:1", "", "done; GITHUB_TOKEN=ghp_abcdefghijklmnopqrst set"), /ghp_abc/);
});
