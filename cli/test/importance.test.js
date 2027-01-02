// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLocalMemory } from "../src/local.js";
import { createSearch, savedImportance } from "../src/local-search.js";
import { fitRecallBudget } from "../src/recall-budget.js";
import { compact, readCompact } from "../src/memory-cleanup.js";

test("importance is determined once at save, with explicit overrides and bounded values", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "importance-"));
  const file = path.join(dir, "local-memory.sqlite");
  let mem = createLocalMemory({ file });
  t.after(async () => { await mem.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  for (const [input, importance, why] of [
    [{ memory_type: "profile" }, 3, "profile"],
    [{ source: ".memro/rules.md" }, 3, "project rule"],
    [{ memory_type: "episodic" }, 1, "event"],
    [{ memory_type: "procedural" }, 2, "fact or procedure"],
    [{ memory_type: "semantic" }, 2, "fact or procedure"],
    [{ memory_type: "profile", importance: 1 }, 1, "explicit"],
    [{ content: "We chose SQLite because writes are durable." }, 3, "decision with reason"],
    [{ content: "Replaces 00000000-0000-4000-8000-000000000001: use pnpm" }, 3, "correction"],
  ]) assert.deepEqual(savedImportance({ content: "build finished", ...input }), { importance, importance_reason: why });
  for (const importance of [0, 4, 1.5, "3", null]) assert.equal(mem.remember({ content: "invalid", importance })[0], 400);
  const row = { content: "Protect starling", project_id: "shop", memory_type: "profile" };
  for (let i = 0; i < 2; i++) assert.equal(mem.remember(row)[0], 200);
  await mem.close();
  mem = createLocalMemory({ file });
  const [, { results }] = await mem.search({ query: "starling", project_id: "shop" });
  assert.equal(results[0].importance, 3);
  assert.equal(results[0].importance_reason, "profile");
  compact(dir);
  assert.equal([...readCompact(dir, "shop")].length, 2);
});

test("legacy rows stay neutral, exact ties favor rules and eligibility still wins", () => {
  const row = { content: "deploy target", project_id: "shop", created_at: "2026-01-01" };
  const rows = [{ ...row, id: "old" }, { ...row, id: "new", created_at: "2026-03-01" }];
  const rank = notes => createSearch().rank(notes, "deploy", { project: "shop", limit: 10 }).map(x => x.id);
  assert.deepEqual(rank(rows), ["new", "old"]);
  assert.deepEqual(rank([...rows, { ...row, id: "rule", importance: 3 },
    { ...row, id: "hidden", importance: 3, project_id: "other" },
    { ...row, id: "expired", importance: 3, valid_until: "2020-01-01T00:00:00Z" },
    { ...row, id: "unrelated", importance: 3, content: "flowers" }]), ["rule", "new", "old"]);
  const hits = [{ ...row, id: "a", similarity: 1, importance: 1 }, { ...row, id: "b", content: "deploy backup", similarity: 0.3, importance: 3 }];
  const budget = Math.ceil((Buffer.byteLength(JSON.stringify(hits[0])) + 43) / 4);
  assert.deepEqual(fitRecallBudget(hits, budget).results, [hits[0]]);
});
