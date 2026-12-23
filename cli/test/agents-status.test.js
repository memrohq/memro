// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { agentRows } from "../src/cli.js";

test("agents prefers live status across duplicate, synced and released rows", () => {
  const live = { resource: "agents/codex:a", holder_session: "codex:a", heartbeat_at: "2026-12-23T11:35:00Z", intent: "working" };
  const old = { ...live, heartbeat_at: "2026-12-23T11:30:00Z", reason: "crashed" };
  const released = { ...live, released_at: live.heartbeat_at, reason: "crashed" };
  const file = { resource: "repo/a", session_id: "codex:a" };
  for (const rows of [[old, live, released], [live, released, old]]) {
    const item = agentRows([...rows, file, file]).get("codex:a");
    assert.equal(item.status.reason, "working");
    assert.deepEqual(item.files, ["repo/a"]);
  }
});

test("missing board status uses only a fresh local lifecycle, never task details", () => {
  for (const id of ["codex", "claude-code", "cursor", "opencode", "vscode", "windsurf", "antigravity", "gemini-cli"]) {
    const session_id = id + ":abc";
    const read = (at, machine = os.hostname()) => agentRows([{ resource: "repo/x", session_id }],
      () => ({ at, status: { v: 1, machine, state: "working", task: "private" } }), 100000).get(session_id);
    assert.equal(read(95000).status.reason, "working (local hook)");
    assert.equal(read(1).status, null);
    assert.equal(read(95000, "remote.invalid").status, null);
  }
});
