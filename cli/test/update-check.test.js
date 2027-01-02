// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isNewer, updateNotice } from "../src/update-check.js";

const setup = (t, latest = "0.1.21") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-update-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const fetchImpl = async (url) => { calls.push(String(url)); return new Response(JSON.stringify({ version: latest })); };
  const check = (over = {}) => updateNotice({ current: "0.1.20", env: {}, isTTY: true, now: 1_000_000,
    file: path.join(dir, "update-check.json"), fetchImpl, ...over });
  return { calls, check };
};

test("versions compare by number, and prereleases are never offered", () => {
  assert.equal(isNewer("0.1.21", "0.1.20"), true);
  assert.equal(isNewer("0.2.0", "0.1.99"), true);
  assert.equal(isNewer("0.1.20", "0.1.20"), false);
  assert.equal(isNewer("0.1.9", "0.1.20"), false);
  assert.equal(isNewer("0.1.21-beta.1", "0.1.20"), false);
});

test("a newer release on npm gives a one-line notice, asking npm at most once a day", async (t) => {
  const { calls, check } = setup(t);
  assert.match(await check(), /^Memro 0\.1\.21 is available \(you have 0\.1\.20\)\. Update: npx memro-cli@latest doctor$/);
  assert.match(await check({ now: 1_000_000 + 60_000 }), /0\.1\.21 is available/, "the cached answer still shows");
  assert.equal(calls.length, 1);
  await check({ now: 1_000_000 + 25 * 3600_000 });
  assert.equal(calls.length, 2, "a day later it asks again");
  assert.equal(calls[0], "https://registry.npmjs.org/memro-cli/latest");
});

test("no notice when up to date", async (t) => {
  assert.equal(await setup(t, "0.1.20").check(), "");
});

test("never asks npm offline, in CI, when turned off, or when no person is watching", async (t) => {
  const { calls, check } = setup(t);
  for (const over of [{ offline: true }, { env: { CI: "true" } }, { env: { NO_UPDATE_NOTIFIER: "1" } },
    { env: { MEMRO_NO_UPDATE_CHECK: "1" } }, { isTTY: false }]) {
    assert.equal(await check(over), "", JSON.stringify(over));
  }
  assert.equal(calls.length, 0);
});

test("an unreachable or odd registry gives no notice and waits a day before asking again", async (t) => {
  const { check } = setup(t);
  let asked = 0;
  const down = async () => { asked++; throw new Error("offline"); };
  assert.equal(await check({ fetchImpl: down }), "");
  assert.equal(await check({ fetchImpl: down, now: 1_000_000 + 3600_000 }), "");
  assert.equal(asked, 1);
  const odd = async () => new Response(JSON.stringify({ version: "latest; rm -rf /" }));
  assert.equal(await check({ fetchImpl: odd, now: 1_000_000 + 25 * 3600_000 }), "");
});

test("temporary npx and project shims do not count as a standalone CLI", async (t) => {
  const { check } = setup(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-path-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shim = path.join(dir, "_npx", "hash", "node_modules", ".bin");
  const global = path.join(dir, "bin");
  for (const bin of [shim, global]) {
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, process.platform === "win32" ? "memro.cmd" : "memro"), "", { mode: 0o755 });
  }
  assert.match(await check({ env: { PATH: shim } }), /Update: npx memro-cli@latest doctor$/);
  assert.match(await check({ env: { PATH: [shim, global].join(path.delimiter) } }), /Update: memro update$/);
});
