// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { approvalLink } from "../src/cli.js";
import { claudePath } from "../src/clients.js";

test("only an approval link on the API's own site is opened", () => {
  const api = "https://api.memro.co";
  assert.equal(approvalLink("https://app.memro.co/connect?code=AB-CD", api), "https://app.memro.co/connect?code=AB-CD");
  assert.equal(approvalLink("http://localhost:5173/connect?code=X", "http://localhost:8081"), "http://localhost:5173/connect?code=X");
  for (const bad of ["https://evil.example/connect", "http://app.memro.co/connect", "file:///etc/passwd",
    "javascript:alert(1)", "https://user:pw@app.memro.co/", "https://app.memro.co.evil.example/", "not a url"]) {
    assert.equal(approvalLink(bad, api), "", bad);
  }
  // Characters cmd.exe would treat as commands are percent-encoded or harmless once no shell runs it.
  assert.doesNotMatch(approvalLink('https://app.memro.co/connect?code=A"&calc', api), /"/);
});

test("on Windows claude is found only in absolute PATH folders, never the current one", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-claude-path-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude.cmd"), "");
  const winBin = `C:\\Users\\me\\bin`;
  assert.equal(claudePath({ PATH: `.;bin;${winBin}`, PATHEXT: ".EXE;.CMD" }, "win32"), "", "relative folders are skipped");
  assert.equal(claudePath({}, "linux"), "claude");
  fs.rmSync(dir, { recursive: true, force: true });
});
