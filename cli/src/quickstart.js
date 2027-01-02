// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "./child.js";
import { findClient, HOOK_FILE } from "./clients.js";
import { pickOne } from "./picker.js";
import * as ui from "./ui.js";

const usage = (cmd = cliCommand()) => `Run ${cmd} quickstart codex or ${cmd} quickstart claude.`;

export async function chooseTool(args) {
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(usage() + "\nSet up local memory for one tool across projects and try a temporary memory. No account required.");
    return;
  }
  const tools = [findClient("codex"), findClient("claude-code")];
  if (args.length) {
    const selected = findClient(args[0]);
    if (args.length !== 1 || !tools.includes(selected)) throw Error(usage());
    return selected;
  }
  const detected = tools.filter(tool => tool.detect({ scope: "user" }));
  if (detected.length === 1) return detected[0];
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error(usage());
  const choice = await pickOne(tools.map(tool => ({ label: tool.name, tool })), {
    title: "Which tool should use local memory across projects?",
  });
  if (!choice) return ui.cancelled();
  return choice.tool;
}

export function demonstrateMemory(profile) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "memro-quickstart-")));
  const probe = fileURLToPath(new URL("./quickstart-probe.js", import.meta.url));
  const content = "Run the test suite with pnpm test.";
  const query = "How do I run the test suite?";
  ui.gap();
  ui.line("Trying a temporary memory…");
  try {
    // Only use the known Memro launcher. Never run commands from a client config.
    const result = execFileSync(process.execPath, [probe, path.dirname(HOOK_FILE()), profile || "developer"], {
      cwd: home, timeout: 20_000, encoding: "utf8", input: JSON.stringify({ content, query }),
      stdio: ["pipe", "pipe", "pipe"],
      env: { HOME: home, USERPROFILE: home, MEMRO_HOME: home, CODEX_HOME: path.join(home, ".codex"),
        TMP: home, TEMP: home, TMPDIR: home, SystemRoot: process.env.SystemRoot, PATH: home,
        MEMRO_KEYCHAIN: "off", MEMRO_DISABLE_AUTO_UPDATE: "1", MEMRO_DISABLE_CONFLICT_SCAN: "1" },
    });
    const recalled = JSON.parse(result);
    if (recalled !== content) throw Error("Unexpected recall");
    ui.report("Saved      " + content + "\nNew session\nAsked      " + query + "\nRecalled   " + recalled);
  } catch {
    throw Error(`The tool is configured, but Memro could not verify saving and recalling a sample. Run ${cliCommand()} doctor.`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 });
  }
  ui.ok("Memory verified", "· Sample removed");
}
