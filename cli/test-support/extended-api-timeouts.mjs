// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";

if (process.env.MEMRO_TEST_PLUGIN_LOG && process.argv[2] === "opencode") {
  fs.appendFileSync(process.env.MEMRO_TEST_PLUGIN_LOG,
    JSON.stringify([process.env.PATH, process.env.MEMRO_DISABLE_CONFLICT_SCAN]) + "\n");
}

// Installed-hook conformance uses a local fake API while the full test suite
// runs many workers. Keep the hook's local HTTP request from timing out only
// because this test process was descheduled; dedicated budget tests exercise
// the production timeout separately.
const request = globalThis.fetch;
globalThis.fetch = (url, init) => {
  if (new URL(url).hostname !== "127.0.0.1") return request(url, init);
  return request(url, { ...init, signal: AbortSignal.timeout(60_000) });
};
