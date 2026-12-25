// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { contractChanges, contractUses } from "../src/contracts.js";
import { projectSymbols } from "../src/symbol-status.js";

const patch = (removed, added) => [...removed.map((l) => "-" + l), ...added.map((l) => "+" + l)].join("\n");
const names = (rows) => rows.map((r) => r.name);

test("a column rename in a migration meets another branch's query (#291)", () => {
  const changed = contractChanges([{ file: "server/migrations/0080_rename_email.sql",
    patch: patch([], ["ALTER TABLE users RENAME COLUMN email TO email_address;"]) }]);
  assert.deepEqual(changed.map((r) => [r.kind, r.name, r.changes[0]]), [["column", "column:users.email", "renamed to email_address"]]);
  const used = contractUses([{ file: "server/internal/store/users.go",
    patch: patch([], ["\terr := s.Pool.QueryRow(ctx, `SELECT id, email FROM users WHERE id = $1`, id).Scan(&u.ID, &u.Email)"]) }]);
  assert.ok(names(used).includes("column:users.email"), names(used).join(", "));
  // Dropping a column and a table are changes too.
  assert.deepEqual(names(contractChanges([{ file: "m.sql", patch: patch([], ["ALTER TABLE users DROP COLUMN legacy;", "DROP TABLE IF EXISTS sessions_old;"]) }])),
    ["column:users.legacy", "table:sessions_old"]);
});

test("a removed route meets another branch's client call (#291)", () => {
  const changed = contractChanges([{ file: "server/internal/api/server.go",
    patch: patch(['\tprotected("GET /coordination/tasks/graph", s.coordinationTaskGraph)'], []) }]);
  assert.deepEqual(changed.map((r) => [r.kind, r.name, r.changes[0]]), [["route", "route:/coordination/tasks/graph", "GET removed"]]);
  const used = contractUses([{ file: "cli/src/tasks.js", patch: patch([], ['    const result = await call(`/graph`);', '  const graph = await fetch(api + "/coordination/tasks/graph");']) }]);
  assert.ok(names(used).includes("route:/coordination/tasks/graph"));
  // A route that moves to another line of the same file isn't removed.
  assert.deepEqual(contractChanges([{ file: "server.go", patch: patch(['protected("GET /a", h)'], ['\tprotected("GET /a", h)']) }]), []);
  // Express routes count too.
  assert.deepEqual(names(contractChanges([{ file: "app.js", patch: patch(["app.delete('/items/:id', remove)"], []) }])), ["route:/items/:id"]);
});

test("a renamed env var meets another branch's read (#291)", () => {
  const changed = contractChanges([{ file: "server/config/config.go",
    patch: patch(['\t\tMemorySoftCap: envInt("MEMORY_SOFT_CAP", 1000),'], ['\t\tMemorySoftCap: envInt("MEMORY_CAP_PER_AGENT", 1000),']) }]);
  assert.deepEqual(changed.map((r) => [r.kind, r.name, r.changes[0]]), [["env", "env:MEMORY_SOFT_CAP", "renamed to MEMORY_CAP_PER_AGENT"]]);
  const used = contractUses([{ file: "deploy/check.js", patch: patch([], ["const cap = Number(process.env.MEMORY_SOFT_CAP || 1000);"]) }]);
  assert.deepEqual(names(used), ["env:MEMORY_SOFT_CAP"]);
});

test("contracts survive the status projection; code-shaped names still apply to code symbols", () => {
  const { changed_symbols, used_symbols } = projectSymbols(
    [{ file: "m.sql", kind: "column", name: "column:users.email", contract_changed: true, changes: ["renamed to email_address"] },
      { file: "x.js", kind: "function", name: "column:bad", contract_changed: true }],
    [{ kind: "env", name: "env:MEMORY_SOFT_CAP" }, { kind: "env", name: "env:memro_sk_secret" }]);
  assert.deepEqual(changed_symbols, [{ name: "column:users.email", kind: "column", file: "m.sql", contract_changed: true, changes: ["renamed to email_address"] }]);
  assert.deepEqual(used_symbols, [{ name: "env:MEMORY_SOFT_CAP" }]);
});
