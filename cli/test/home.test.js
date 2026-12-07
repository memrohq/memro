import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { HOOK_FILE } from "../src/clients.js";
import { localFile } from "../src/local.js";
import { firstPlanPrompt } from "../src/plan.js";
import { stateFile } from "../src/status.js";

test("MEMRO_HOME isolates hook, plan, status, and local coordinator state", () => {
  const previous = process.env.MEMRO_HOME;
  const previousHooks = process.env.MEMRO_HOOKS_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-home-"));
  process.env.MEMRO_HOME = root;
  delete process.env.MEMRO_HOOKS_DIR;
  try {
    assert.equal(HOOK_FILE(), path.join(root, ".memro", "hooks", "memro-hook.mjs"));
    assert.equal(stateFile("agent:one"), path.join(root, ".memro", "hooks", "state-agent_one.json"));
    assert.equal(localFile(), path.join(root, ".memro", "local.json"));
    assert.equal(firstPlanPrompt("agent:one", "write a plan"), true);
    assert.ok(fs.existsSync(path.join(root, ".memro", "hooks", "plan-prompt-agent_one.json")));
  } finally {
    if (previous === undefined) delete process.env.MEMRO_HOME;
    else process.env.MEMRO_HOME = previous;
    if (previousHooks === undefined) delete process.env.MEMRO_HOOKS_DIR;
    else process.env.MEMRO_HOOKS_DIR = previousHooks;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
