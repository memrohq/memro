// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { HOOK_MODULES, installHookFiles } from "../src/clients.js";

test("installed hook and coordinator include every relative import in HOOK_MODULES", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro hook modules "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hooks = path.join(root, ".memro", "hooks");
  installHookFiles(hooks);
  // Older Node versions require explicit ESM mode for the sibling .js files.
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');

  const entries = ["memro-hook.mjs", "memro-local.mjs"];
  const modules = new Set(HOOK_MODULES);
  for (const name of [...entries, ...modules]) {
    const source = fs.readFileSync(path.join(hooks, name), "utf8");
    // Include re-exports, side-effect imports and lazy literal imports.
    const relative = /\b(?:from\s*|import\s*(?:\(\s*)?)["'](\.{1,2}\/[^"']+)["']/g;
    for (const [, specifier] of source.matchAll(relative)) {
      const dependency = path.posix.join(path.posix.dirname(name), specifier);
      assert.ok(modules.has(dependency), name + " imports " + specifier + " missing from HOOK_MODULES");
    }
  }
  // Let Node resolve the static import graph outside the source tree too.
  for (const name of entries) await import(pathToFileURL(path.join(hooks, name)).href);
});
