// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { withSession } from "../src/clients.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, toolsIn } from "../src/cli.js";

test("connect --tools picks the Memro tool set in the MCP address", () => {
  const base = "https://mcp.memro.co/mcp";
  assert.equal(new URL(withSession(base, "codex")).searchParams.get("tools"), "developer");
  assert.equal(new URL(withSession(base, "codex", "lite")).searchParams.get("tools"), "lite");
  assert.equal(new URL(withSession(base + "?tools=full", "codex", "lite")).searchParams.get("tools"), "lite", "the flag wins");
  assert.equal(new URL(withSession(base + "?tools=full", "codex")).searchParams.get("tools"), "full", "an existing choice stays");
  assert.equal(parseArgs(["connect", "--tools", "lite"]).tools, "lite");
  assert.throws(() => parseArgs(["connect", "--tools", "everything"]), /lite, developer or full/);
});

test("new desktop connections list just memory tools and retain explicit profiles (#512)", () => {
  const base = "https://mcp.memro.co/mcp";
  const profile = (id, tools, url = base) => new URL(withSession(url, id, tools)).searchParams.get("tools");
  assert.equal(profile("claude-desktop"), "lite");
  for (const id of ["codex", "claude-code", "gemini-cli", "cursor", "opencode", "zed"]) assert.equal(profile(id), "developer");
  assert.equal(profile("claude-desktop", undefined, base + "?tools=full"), "full");
  assert.equal(profile("claude-desktop", "developer"), "developer");
});

test("a legacy Claude Desktop connection keeps developer on reconnect (#512)", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-desktop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "claude_desktop_config.json");
  const base = "https://mcp.memro.co/mcp";
  const profile = () => new URL(withSession(base, "claude-desktop", toolsIn(file))).searchParams.get("tools");
  assert.equal(profile(), "lite");
  const configure = url => fs.writeFileSync(file, JSON.stringify({ mcpServers: { memro: {
    command: "npx", args: ["-y", "mcp-remote", url]
  } } }));
  configure(base);
  assert.equal(profile(), "developer");
  configure(base + "?tools=full");
  assert.equal(profile(), "full");
});
