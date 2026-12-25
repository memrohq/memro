// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { readFileSync } from "node:fs";
import assert from "node:assert";

// Plain-node unit test for repoName (no test runner configured in apps/dashboard).
// Extracts the shipped repoName function from Organization.jsx by brace matching,
// so it tests the real source, not a copy.
const src = readFileSync(new URL("../src/views/Organization.jsx", import.meta.url), "utf8");
const start = src.indexOf("export function repoName(line) {");
if (start === -1) throw new Error("repoName not found in Organization.jsx");
let depth = 0, end = start;
for (let i = start; i < src.length; i++) {
  if (src[i] === "{") depth++;
  else if (src[i] === "}") { depth--; if (depth === 0) { end = i + 1; break; } }
}
const fnSrc = src.slice(start, end).replace(/^export\s+/, "");
const repoName = new Function("return " + fnSrc)();

const cases = [
  ["https://github.com/memrohq/memro", "memrohq/memro"],
  ["https://github.com/acme/shop.git", "acme/shop"],
  ["git@github.com:acme/shop.git", "acme/shop"],
  ["github.com/acme/shop", "acme/shop"],
  ["http://git.company.com/team/repo", "team/repo"],
  ["not-a-repo", null],
  ["123e4567-e89b-12d3-a456-426614174000", null],
  ["", null],
];
for (const [input, expected] of cases) {
  const got = repoName(input);
  assert.strictEqual(got, expected, `repoName(${JSON.stringify(input)}) = ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
}
console.log("repoName tests passed");
