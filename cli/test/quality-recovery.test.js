// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { sqliteAvailable } from "../src/light-store.js";
import { offlineDrill } from "../bench/quality/offline.mjs";

test("installed MCP and coordinator preserve notes, receipts and ownership across a crash and restore",
  { skip: !sqliteAvailable() }, async () => {
    const report = await offlineDrill();
    assert.equal(report.contention.owners, 1);
    assert.equal(report.recovery.afterRestore, report.recovery.acknowledged);
    for (const hook of Object.values(report.hooks)) {
      assert.equal(hook.process.samples, 1);
      assert.equal(hook.handler.samples, 1);
    }
  });
