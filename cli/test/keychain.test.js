// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KEYCHAIN, keychain, keyStorage, readCredentials, removeCredentials, writeCredentials } from "../src/keychain.js";

const KEY = "memro_sk_abcdefghijklmnop";

// A fake `security` / `secret-tool`, recording every argv and stdin.
function fakeRun(store = new Map()) {
  const calls = [];
  const run = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, input: opts.input });
    if (cmd === "secret-tool" && args[0] === "--version") return "secret-tool 0.21";
    if (cmd === "security" && args[0] === "-i") {
      const m = opts.input.match(/-a "([^"]+)" -w "([^"]+)"/);
      store.set(m[1], m[2]);
      return "";
    }
    if (cmd === "secret-tool" && args[0] === "store") { store.set(args.at(-1), opts.input); return ""; }
    const account = cmd === "security" ? args[args.indexOf("-a") + 1] : args.at(-1);
    if (args[0] === "find-generic-password" || args[0] === "lookup") {
      if (!store.has(account)) throw new Error("not found");
      return store.get(account) + "\n";
    }
    store.delete(account);
    return "";
  };
  return { run, calls, store };
}

function credsFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro keychain "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "credentials.json");
}

for (const platform of ["darwin", "linux"]) {
  test(`${platform}: the key moves to the keychain and never onto a command line (#284)`, (t) => {
    const file = credsFile(t);
    const fake = fakeRun();
    const kc = keychain({ platform, env: { MEMRO_KEYCHAIN: "on" }, run: fake.run });
    writeCredentials(file, { api_url: "https://api.memro.co/", agent_id: "a1", api_key: KEY }, kc);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.api_key, undefined);
    assert.equal(saved.api_key_store, KEYCHAIN);
    assert.equal(fake.store.get("https://api.memro.co"), KEY);
    assert.ok(fake.calls.every((c) => !c.args.some((a) => a.includes(KEY))), "the key is passed on stdin only");
    assert.equal(readCredentials(file, kc).api_key, KEY);
    assert.equal(keyStorage(file, kc), KEYCHAIN);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    removeCredentials(file, kc);
    assert.equal(fs.existsSync(file), false);
    assert.equal(fake.store.size, 0);
  });
}

test("without a keychain, or when it fails, the key stays in the 0600 file", (t) => {
  const file = credsFile(t);
  for (const kc of [
    keychain({ platform: "win32", env: { MEMRO_KEYCHAIN: "on" }, run: fakeRun().run }),
    keychain({ platform: "linux", env: { MEMRO_KEYCHAIN: "on" }, run: () => { throw new Error("no secret-tool"); } }),
  ]) assert.equal(kc, null);
  const broken = { set() { throw new Error("locked"); }, get() { return ""; }, remove() {} };
  writeCredentials(file, { api_url: "https://api.memro.co", api_key: KEY }, broken);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).api_key, KEY);
  // A keychain that accepts but returns something else is not trusted either.
  writeCredentials(file, { api_url: "https://api.memro.co", api_key: KEY }, { set() {}, get: () => "other", remove() {} });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).api_key, KEY);
  // Keys or URLs with characters that could break the stdin command stay in the file.
  const fake = fakeRun();
  const kc = keychain({ platform: "darwin", env: { MEMRO_KEYCHAIN: "on" }, run: fake.run });
  writeCredentials(file, { api_url: "https://api.memro.co", api_key: 'memro_sk_x" -w "evil' }, kc);
  assert.equal(fake.store.size, 0);
  writeCredentials(file, { api_url: 'https://x" -a "y', api_key: KEY }, kc);
  assert.equal(fake.store.size, 0);
});

test("tests and MEMRO_KEYCHAIN=off never use the real keychain", () => {
  const run = () => { throw new Error("must not run"); };
  assert.equal(keychain({ platform: "darwin", env: { NODE_TEST_CONTEXT: "child-v8" }, run }), null);
  assert.equal(keychain({ platform: "darwin", env: { MEMRO_KEYCHAIN: "off" }, run }), null);
  assert.equal(keychain({ platform: "darwin", env: {}, run }) !== null, true);
  // The default here is off, because this file runs under node --test.
  assert.equal(keychain(), null);
});

test("a key stored in the keychain but missing reads as signed out", (t) => {
  const file = credsFile(t);
  fs.writeFileSync(file, JSON.stringify({ api_url: "https://api.memro.co", api_key_store: KEYCHAIN }));
  const kc = keychain({ platform: "darwin", env: { MEMRO_KEYCHAIN: "on" }, run: fakeRun().run });
  assert.equal(readCredentials(file, kc).api_key, undefined);
  assert.equal(readCredentials(file, false).api_key, undefined);
  assert.equal(readCredentials(path.join(path.dirname(file), "none.json"), kc), null);
});
