// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { bloodAsset, installBlood, verifiedBinary } from "../src/blood-download.js";

const bytes = Buffer.from([0, 255, 65, 80]);
const asset = { url: "https://github.com/memrohq/memro/releases/download/test/fixture",
  hash: createHash("sha256").update(bytes).digest("hex") };
function target(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-binary-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return path.join(root, "bin", "memro-blood");
}

test("release pins cover exactly the supported targets", () => {
  for (const [platform, arch] of [["linux","x64"], ["linux","arm64"], ["darwin","arm64"], ["win32","x64"]]) {
    const pin = bloodAsset(platform, arch);
    assert.match(pin.hash, /^[0-9a-f]{64}$/);
    assert.equal(pin.url, "https://github.com/memrohq/memro/releases/download/memro-blood-v0.1.0/memro-blood-" +
      platform + "-" + arch + (platform === "win32" ? ".exe" : ""));
  }
  assert.throws(() => bloodAsset("darwin","x64"), /No tested/);
});

test("download once, follow a GitHub asset redirect, then use the verified cache offline", async t => {
  const file = target(t);
  const location = "https://release-assets.githubusercontent.com/test";
  const requests = [];
  const request = async (url, options) => {
    requests.push(url);
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "manual");
    return url === asset.url ? Response.redirect(location, 302) : new Response(bytes);
  };
  await installBlood(file, asset, request);
  await installBlood(file, asset, request);
  assert.deepEqual(requests, [asset.url, location]);
  assert.deepEqual(fs.readFileSync(file), bytes);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o700);
  fs.writeFileSync(file, "changed");
  await assert.rejects(installBlood(file, asset, request), /SHA256/);
  assert.equal(requests.length, 2);
  assert.equal(fs.readFileSync(file, "utf8"), "changed");
});

test("failed or oversized downloads never install or leave staging files", async t => {
  const file = target(t);
  for (const [reply, expected] of [
    [() => new Response("wrong"), /SHA256/],
    [() => new Response(null, {status: 404}), /404/],
    [() => new Response(bytes, {headers: {"content-length": 40000000}}), /too large/],
    [() => Response.redirect("https://example.org/asset", 302), /redirect/],
    [() => { throw Error("offline"); }, /offline/],
  ]) {
    await assert.rejects(installBlood(file, asset, reply), expected);
    assert.equal(fs.existsSync(path.dirname(file)), false);
  }
});

test("concurrent downloads publish one verified binary without overwriting", async t => {
  const file = target(t);
  await Promise.all([1,2].map(() => installBlood(file, asset, () => new Response(bytes))));
  assert.equal(verifiedBinary(file, asset), true);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test("refuse a linked bin folder", async t => {
  const file = target(t);
  const dir = path.dirname(file);
  const outside = path.join(path.dirname(dir), "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, dir, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(installBlood(file, asset, () => new Response(bytes)), /private bin/);
  assert.deepEqual(fs.readdirSync(outside), []);
});
