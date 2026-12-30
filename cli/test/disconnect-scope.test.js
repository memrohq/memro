// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { machineWideTools } from "../src/cli.js";

// #455: disconnect names the tools it removes machine-wide; connect says a project setup is separate.
test("machine-wide tools are the ones whose user config has a Memro server", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-scope-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const withMemro = path.join(dir, "a.json");
  const without = path.join(dir, "b.json");
  fs.writeFileSync(withMemro, JSON.stringify({ mcpServers: { memro: { url: "https://mcp.memro.co/mcp" } } }));
  fs.writeFileSync(without, JSON.stringify({ mcpServers: { other: { url: "https://example.com" } } }));
  const tool = (name, file, user = true) => ({ name, supportsScope: (s) => s === "user" ? user : true, file: () => file });
  const tools = [tool("Claude Code", withMemro), tool("Cursor", without), tool("Missing", path.join(dir, "none.json")),
    tool("Project only", withMemro, false)];
  assert.deepEqual(machineWideTools(dir, tools).map((c) => c.name), ["Claude Code"]);
});
