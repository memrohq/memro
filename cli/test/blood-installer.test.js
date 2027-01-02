// Copyright 2027 Memro (https://memro.co)
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bloodAsset } from "../src/blood-download.js";

const file = fileURLToPath(new URL("../../blood/release/install.sh", import.meta.url));

test("portable Blood installer follows the reviewed CLI tag and platform checksums", () => {
  const script = fs.readFileSync(file, "utf8");
  for (const [platform, arch] of [["linux","x64"], ["linux","arm64"], ["darwin","arm64"]]) {
    const { url, hash } = bloodAsset(platform, arch);
    const [tag, asset] = url.split("/").slice(-2);
    assert.ok(script.includes("tag=" + tag + "\n"));
    assert.ok(script.includes("asset=" + asset + "\n      expected=" + hash));
  }
});

test("installer rejects bad downloads and preserves existing files", {skip: process.platform === "win32"}, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blood install "));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const stub = (name, code) => fs.writeFileSync(path.join(root, name), "#!/bin/sh\n" + code, {mode:0o700});
  stub("uname", 'if [ "$1" = "-s" ]; then echo Linux; else echo x86_64; fi');
  stub("curl", 'while [ "$1" != "-o" ]; do shift || exit 1; done; echo incorrect > "$2"');
  const run = () => spawnSync("sh", [file], {encoding:"utf8", env:{HOME:root, PATH:root + ":/usr/bin:/bin"}});
  const bad = run();
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /checksum mismatch/);
  const dir = path.join(root, ".memro", "bin");
  assert.deepEqual(fs.readdirSync(dir), []);
  const exe = path.join(dir,"memro-blood");
  fs.writeFileSync(exe, "local build", { mode:0o700 });
  assert.match(run().stderr, /Existing/);
  assert.equal(fs.readFileSync(exe,"utf8"), "local build");
  fs.unlinkSync(exe);
  fs.symlinkSync(file, exe);
  assert.match(run().stderr, /linked/);
});
