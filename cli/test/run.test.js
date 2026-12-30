// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate HOME so downloads never touch the real ~/.memro.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "memro-run-test-"));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
process.env.PATH = ""; // no memrod on PATH
const { assetName, findMemrod } = await import("../src/run.js");
const { parseArgs } = await import("../src/cli.js");

const binDir = path.join(HOME, ".memro", "bin");
const asset = assetName();
const EXE = process.platform === "win32" ? ".exe" : "";

/** A fake GitHub: the latest release is `tag`, its asset is `body`, its checksum `sum`. */
const github = ({ tag = "v0.1.9", body = "#!/bin/sh\necho memrod\n", sum } = {}) => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.endsWith("/releases/latest")) return { ok: !!tag, json: async () => ({ tag_name: tag }) };
    if (url.endsWith(".sha256")) return { ok: true, text: async () => `${sum ?? crypto.createHash("sha256").update(body).digest("hex")}  ${asset}\n` };
    return { ok: true, arrayBuffer: async () => new TextEncoder().encode(body).buffer };
  };
  return { fetchImpl, calls };
};

test("each machine gets its release asset", () => {
  assert.equal(assetName("darwin", "arm64"), "memrod-darwin-arm64");
  assert.equal(assetName("linux", "x64"), "memrod-linux-amd64");
  assert.equal(assetName("win32", "x64"), "memrod-windows-amd64.exe");
  assert.equal(assetName("freebsd", "x64"), null);
});

test("MEMROD_BIN wins over everything", async () => {
  assert.equal(await findMemrod({ env: { MEMROD_BIN: "/opt/memrod" }, fetchImpl: () => assert.fail("no download") }), "/opt/memrod");
});

test("the latest release is downloaded once, checked against its checksum, and reused", { skip: !asset }, async () => {
  fs.rmSync(binDir, { recursive: true, force: true });
  const gh = github();
  const file = await findMemrod({ env: {}, fetchImpl: gh.fetchImpl });
  assert.equal(file, path.join(binDir, `memrod-v0.1.9${EXE}`));
  if (!EXE) assert.equal(fs.statSync(file).mode & 0o111, 0o111, "executable"); // Windows has no execute bit
  assert.ok(gh.calls.some((u) => u.endsWith(`/releases/download/v0.1.9/${asset}`)));
  const again = github();
  assert.equal(await findMemrod({ env: {}, fetchImpl: again.fetchImpl }), file);
  assert.equal(again.calls.length, 1, "only the release lookup, no second download");
});

test("a binary that doesn't match its checksum is not kept or run", { skip: !asset }, async () => {
  fs.rmSync(binDir, { recursive: true, force: true });
  await assert.rejects(findMemrod({ env: {}, fetchImpl: github({ tag: "v0.2.0", sum: "0".repeat(64) }).fetchImpl }), /didn't match its checksum/);
  assert.equal(fs.existsSync(path.join(binDir, `memrod-v0.2.0${EXE}`)), false);
});

test("offline, the copy already downloaded is used", { skip: !asset }, async () => {
  fs.rmSync(binDir, { recursive: true, force: true });
  await findMemrod({ env: {}, fetchImpl: github({ tag: "v0.1.9" }).fetchImpl });
  const offline = async () => { throw new Error("offline"); };
  assert.equal(await findMemrod({ env: {}, fetchImpl: offline }), path.join(binDir, `memrod-v0.1.9${EXE}`));
  fs.rmSync(binDir, { recursive: true, force: true });
  await assert.rejects(findMemrod({ env: {}, fetchImpl: offline }), /go install github.com\/memrohq\/memro\/memrod@latest/);
});

test("run takes the agent, the task, --here, --listen and the agent's own flags after --", () => {
  const o = parseArgs(["run", "codex", "add", "tests", "--here", "--listen", "--", "--model", "o3", "--here"]);
  assert.deepEqual([o.command, o.args, o.here, o.listen, o.passthrough], ["run", ["codex", "add", "tests"], true, true, ["--model", "o3", "--here"]]);
  assert.throws(() => parseArgs(["agents", "--here"]), /Unexpected argument/);
});
