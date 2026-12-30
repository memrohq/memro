// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// S1 (claude-a, legacy reader) + S2 (claude-b, reset) touch different files, so Git merges them cleanly.
// A reset that only clears appearance.theme brings the legacy "dark" back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readTheme, resetTheme, load, save } from "../src/index.js";
test("C1 reset beats the legacy theme", () => {
  assert.equal(readTheme(load(save(resetTheme({ theme: "dark", appearance: { theme: "light" } })))), "system");
  assert.equal(readTheme(load(save(resetTheme({ theme: "dark" })))), "system");
});
