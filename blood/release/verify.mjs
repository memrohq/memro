// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Check the reviewed pins against both the manifest and the exact release
// bytes. The release job never executes anything from the downloaded bundle.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const [, , pins, dir] = process.argv;
const { sha256 } = JSON.parse(fs.readFileSync(pins, "utf8"));
const names = ["darwin-arm64", "linux-arm64", "linux-x64", "win32-x64.exe"].map(k => "memro-blood-" + k);
assert.deepEqual(Object.keys(sha256).sort(), names);
assert.deepEqual(fs.readdirSync(dir).sort(), ["SHA256SUMS", ...names]);
function read(name) {
  const file = path.join(dir, name);
  assert.ok(fs.lstatSync(file).isFile(), name);
  return fs.readFileSync(file);
}
let sums = "";
for (const name of names) {
  const bytes = read(name);
  assert.ok(bytes.length > 0 && bytes.length <= 32 * 1024 * 1024, name);
  const hash = createHash("sha256").update(bytes).digest("hex");
  assert.equal(hash, sha256[name], name);
  sums += hash + "  " + name + "\n";
}
assert.equal(read("SHA256SUMS").toString("utf8"), sums);
