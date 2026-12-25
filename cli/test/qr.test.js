// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { deviceApprovalQR } from "../src/qr.js";
import { parseArgs } from "../src/cli.js";

test("device approval QR encodes the exact approval URL printed beside it", () => {
  const url = "https://app.memro.co/connect?code=ABCD-EFGH";
  let encoded;
  const display = deviceApprovalQR(url, { columns: 12, generate: (value) => { encoded = value; return "123456789012"; } });
  assert.equal(encoded, url);
  assert.deepEqual(display, { url, qr: "123456789012", reason: "" });
});

test("device approval QR falls back when the terminal is too narrow", () => {
  const display = deviceApprovalQR("https://app.memro.co/connect?code=ABCD-EFGH", {
    columns: 11, generate: () => "123456789012",
  });
  assert.equal(display.qr, "");
  assert.equal(display.reason, "narrow");
  assert.match(display.url, /ABCD-EFGH/);
});

test("--no-qr skips QR generation and retains the approval link", () => {
  let generated = false;
  const url = "https://app.memro.co/connect?code=ABCD-EFGH";
  const display = deviceApprovalQR(url, { columns: 120, noQR: true, generate: () => { generated = true; return "qr"; } });
  assert.equal(generated, false);
  assert.deepEqual(display, { url, qr: "", reason: "disabled" });
});

test("connect accepts --no-qr while other commands reject it", () => {
  assert.equal(parseArgs(["connect", "--no-qr"]).noQR, true);
  assert.throws(() => parseArgs(["status", "--no-qr"]), /Unexpected argument/);
});

test("terminal QR generator renders a printable code", () => {
  const display = deviceApprovalQR("https://app.memro.co/connect?code=ABCD-EFGH", { columns: 120 });
  assert.ok(display.qr.length > 0);
  assert.ok(display.qr.split("\n").every((line) => line.length <= 120));
});
