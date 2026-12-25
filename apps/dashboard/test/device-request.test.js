// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { deviceOperatingSystem, deviceRequestDetails } from "../src/lib/device-request.js";

test("device approval details include the requester, OS, IP and start time", () => {
  assert.deepEqual(deviceRequestDetails({
    client_name: "Memro CLI (macOS) on freya-mac",
    request_user_agent: "node",
    request_ip: "203.0.113.7",
    created_at: "2026-12-25T10:00:00Z",
  }), [
    { label: "Device", value: "Memro CLI (macOS) on freya-mac" },
    { label: "Operating system", value: "macOS" },
    { label: "Request IP", value: "203.0.113.7" },
    { label: "Started", value: "2026-12-25T10:00:00Z" },
  ]);
});

test("the device approval page renders the returned request details", () => {
  const source = fs.readFileSync(new URL("../src/views/Connect.jsx", import.meta.url), "utf8");
  assert.match(source, /deviceRequestDetails\(info\)/);
  assert.match(source, /details\.map\(\(detail\)/);
  assert.match(source, /formatDate\(detail\.value\)/);
});
