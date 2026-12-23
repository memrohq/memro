// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { readTheme, resetTheme, load, save } from "../src/index.js";
test("S2 resetTheme", () => {
  const prefs = { appearance: { theme: "dark" } };
  assert.equal(readTheme(load(save(resetTheme(prefs)))), "system");
  assert.equal(prefs.appearance.theme, "dark", "does not mutate");
});
