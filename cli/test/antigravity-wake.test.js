// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { wakeAntigravity } from "../src/cli.js";

const require = createRequire(import.meta.url);
const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-agy-wake-"));
const dir = path.join(home, ".memro", "wake", "antigravity");
const status = (over = {}) => ({ reason: "idle · memro", status: { tool: "antigravity", machine: os.hostname(),
  checkout: "/work/shop@" + os.hostname(), repo: "/work/shop", ...over } });

test("memro send wakes an idle Antigravity agent only when the extension runs here", () => {
  assert.equal(wakeAntigravity(status(), { home }), "", "no .ready: the extension isn't installed");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".ready"), "1");
  assert.equal(wakeAntigravity(status(), { home, now: 1000 }), "Antigravity agent panel");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8")), { folder: "/work/shop", at: 1000 });
  for (const [why, s] of [["working", { ...status(), reason: "working · memro" }], ["another machine", status({ machine: "other-box" })],
    ["another tool", status({ tool: "codex" })], ["relative folder", status({ checkout: "shop@x", repo: "shop" })]]) {
    assert.equal(wakeAntigravity(s, { home }), "", why);
  }
});

test("the extension only takes wakes for its own folders, and drops stale ones", () => {
  // The extension requires "vscode", which only exists inside the editor.
  const Module = require("node:module");
  const load = Module._load;
  Module._load = (req, ...rest) => (req === "vscode" ? {} : load(req, ...rest));
  let ext;
  try { ext = require("../../integrations/antigravity-wake/extension.js"); } finally { Module._load = load; }
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "memro-agy-ext-"));
  const write = (name, body) => fs.writeFileSync(path.join(box, name), JSON.stringify(body));
  const now = Date.now();
  write("a.json", { folder: "/work/shop/sub", at: now });
  write("b.json", { folder: "/work/bank", at: now });
  write("c.json", { folder: "/work/shop", at: now - 11 * 60 * 1000 });
  write("evil name.json", { folder: "/work/shop", at: now });
  const mine = ext.claimable(box, ["/work/shop"], now).map((f) => path.basename(f));
  assert.deepEqual(mine, ["a.json"], "inside this window's folder, fresh, with a plain name");
  assert.equal(fs.existsSync(path.join(box, "c.json")), false, "a stale wake is deleted, not acted on");
  assert.equal(fs.existsSync(path.join(box, "b.json")), true, "another window's wake is left alone");
  assert.match(ext.WAKE, /^You have a new Memro message/);
});
