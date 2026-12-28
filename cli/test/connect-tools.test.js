// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { withSession } from "../src/clients.js";
import { parseArgs } from "../src/cli.js";

test("connect --tools picks the Memro tool set in the MCP address", () => {
  const base = "https://mcp.memro.co/mcp";
  assert.equal(new URL(withSession(base, "codex")).searchParams.get("tools"), "developer");
  assert.equal(new URL(withSession(base, "codex", "lite")).searchParams.get("tools"), "lite");
  assert.equal(new URL(withSession(base + "?tools=full", "codex", "lite")).searchParams.get("tools"), "lite", "the flag wins");
  assert.equal(new URL(withSession(base + "?tools=full", "codex")).searchParams.get("tools"), "full", "an existing choice stays");
  assert.equal(parseArgs(["connect", "--tools", "lite"]).tools, "lite");
  assert.throws(() => parseArgs(["connect", "--tools", "everything"]), /lite, developer or full/);
});
