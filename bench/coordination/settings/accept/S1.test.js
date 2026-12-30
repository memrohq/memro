// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { readTheme } from "../src/index.js";
test("S1 legacy theme", () => {
  assert.equal(readTheme({ theme: "dark" }), "dark");
  assert.equal(readTheme({ theme: "dark", appearance: { theme: "light" } }), "light");
  assert.equal(readTheme({}), "system");
});
