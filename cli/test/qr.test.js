// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { deviceApprovalQR } from "../src/qr.js";
import { parseArgs } from "../src/cli.js";

test("device approval QR encodes the exact approval URL printed beside it", async () => {
  const url = "https://app.memro.co/connect?code=ABCD-EFGH";
  let encoded;
  const display = await deviceApprovalQR(url, {
    columns: 12,
    loadQRCode: async () => ({ default: { generate: (value, _options, done) => { encoded = value; done("123456789012"); } } }),
  });
  assert.equal(encoded, url);
  assert.deepEqual(display, { url, qr: "123456789012", reason: "" });
});

test("device approval QR falls back when the terminal is too narrow", async () => {
  const display = await deviceApprovalQR("https://app.memro.co/connect?code=ABCD-EFGH", {
    columns: 11,
    loadQRCode: async () => ({ default: { generate: (_value, _options, done) => done("123456789012") } }),
  });
  assert.equal(display.qr, "");
  assert.equal(display.reason, "narrow");
  assert.match(display.url, /ABCD-EFGH/);
});

test("--no-qr skips QR generation and retains the approval link", async () => {
  let generated = false;
  const url = "https://app.memro.co/connect?code=ABCD-EFGH";
  const display = await deviceApprovalQR(url, { columns: 120, noQR: true, loadQRCode: async () => { generated = true; return {}; } });
  assert.equal(generated, false);
  assert.deepEqual(display, { url, qr: "", reason: "disabled" });
});

test("a missing QR package falls back to the approval link", async () => {
  const url = "https://app.memro.co/connect?code=ABCD-EFGH";
  const display = await deviceApprovalQR(url, {
    columns: 120,
    loadQRCode: async () => { throw new Error("ERR_MODULE_NOT_FOUND"); },
  });
  assert.deepEqual(display, { url, qr: "", reason: "unavailable" });
});

test("connect accepts --no-qr while other commands reject it", () => {
  assert.equal(parseArgs(["connect", "--no-qr"]).noQR, true);
  assert.throws(() => parseArgs(["status", "--no-qr"]), /Unexpected argument/);
});

test("terminal QR generator renders a printable code", async () => {
  const display = await deviceApprovalQR("https://app.memro.co/connect?code=ABCD-EFGH", { columns: 120 });
  assert.ok(display.qr.length > 0);
  assert.ok(display.qr.split("\n").every((line) => line.length <= 120));
});
