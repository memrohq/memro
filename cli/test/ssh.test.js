// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "../src/child.js";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ed25519PublicKey, proxyWorkspaceID, workspaceAlias } from "../src/ssh.js";
import { sshCommand, sshConfigBlock } from "../src/ssh.js";

const workspace = "4f16c7a8-b374-4e2e-bf64-1af44e510123";

test("workspace aliases are stable and reject untrusted host strings", () => {
  assert.equal(workspaceAlias(workspace), `memro-${workspace}`);
  assert.equal(proxyWorkspaceID(`memro-${workspace}`), workspace);
  assert.throws(() => proxyWorkspaceID("memro-../../etc/passwd"), /Invalid workspace ID/);
});

test("ephemeral Ed25519 public key is encoded in OpenSSH authorized-key format", () => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const text = ed25519PublicKey(publicKey);
  const [kind, encoded, comment] = text.split(" ");
  const wire = Buffer.from(encoded, "base64");
  const length = wire.readUInt32BE(0);
  assert.equal(kind, "ssh-ed25519");
  assert.equal(wire.subarray(4, 4 + length).toString(), kind);
  assert.equal(comment, "memro-cli");
  assert.equal(wire.length, 4 + length + 4 + 32);
});

test("Remote-SSH config is parsed by OpenSSH with the Memro proxy and identity paths", (t) => {
  try { execFileSync("ssh", ["-V"], { stdio: "ignore" }); } catch { t.skip("OpenSSH client not installed"); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-ssh-config-"));
  const config = path.join(root, "config");
  const identity = path.join(root, "identity key");
  fs.writeFileSync(config, sshConfigBlock({ id: workspace }, identity));
  const output = execFileSync("ssh", ["-G", "-F", config, workspaceAlias(workspace)], { encoding: "utf8" });
  assert.match(output, new RegExp(`^hostname ${workspaceAlias(workspace)}$`, "m"));
  assert.match(output, /^user memro$/m);
  assert.match(output, new RegExp(`^identityfile ${identity.replaceAll("\\", "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.key$`, "m"));
  assert.match(output, /^certificatefile .*identity key-cert\.pub$/m);
  assert.match(output, /proxycommand npx --yes memro-cli ssh --proxy %h/);
  fs.rmSync(root, { recursive: true, force: true });
});

test("the workspace list is fetched with the signed-in session", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const seen = [];
  globalThis.fetch = async (url, init) => { seen.push([url, init.headers.Authorization]); return Response.json({ workspaces: [] }); };
  await assert.rejects(sshCommand({ args: ["missing"] }, { api: "https://api.test", token: "session" }), /Workspace not found/);
  assert.deepEqual(seen, [["https://api.test/workspaces", "Bearer session"]]);
});
