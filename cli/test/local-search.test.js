// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { createSearch, stem } from "../src/local-search.js";

const FACTS = [
  "Deploys go out on Tuesdays after the smoke test",
  "The billing service was rewritten in Go",
  "cartTotal rounds every line to whole cents",
  "Use pnpm, never npm, in the web app",
  "決済サービスはStripeを使っています",
  "数据库迁移在每周五运行",
  "हम मंगलवार को डिप्लॉय करते हैं",
  "Мы используем PostgreSQL для платежей",
  "The résumé page uses server rendering",
  "Retry failed webhooks three times with backoff",
].map((content, i) => ({ id: `m${i}`, content, created_at: `2026-01-${10 + i}` }));
const top = (query, items = FACTS) => createSearch().rank(items, query)[0]?.content;

test("word forms, code names, accents and a typo find the memory", () => {
  for (const [query, want] of [["when do we deploy", 0], ["cart rounding", 2], ["CART_TOTAL", 2], ["webhook retries", 9],
    ["resume rendering", 8], ["wehbooks", 9], ["which package manager for the web app", 3]]) {
    assert.equal(top(query), FACTS[want].content, query);
  }
  assert.equal(new Set(["deploy", "deploys", "deployed", "deploying"].map(stem)).size, 1);
  assert.equal(stem("policies"), stem("policy"));
});

test("memories in any script are found, with or without spaces between words", () => {
  for (const [query, want] of [["決済", 4], ["決済は何を使う", 4], ["数据库迁移", 5], ["मंगलवार", 6], ["платежей", 7]]) {
    assert.equal(top(query), FACTS[want].content, query);
  }
});

test("a rare word outranks a common one, and a repeated common word can't win", () => {
  const items = ["server server server restarts", "server logs", "server ports", "the server uses redis"]
    .map((content, i) => ({ id: String(i), content, created_at: "2026-01-01" }));
  assert.equal(top("redis server", items), "the server uses redis");
});

test("similarity is the share of the query's words found; the hooks need 0.3", () => {
  const [hit] = createSearch().rank([{ id: "a", content: "memro: tax.js rounds to cents", created_at: "" }], "memro/cli/src/tax.js");
  assert.equal(hit.similarity, 3 / 5);
  assert.equal(createSearch().rank(FACTS, "deploys tuesdays")[0].similarity, 1);
  assert.deepEqual(createSearch().rank(FACTS, "zebra"), []);
  assert.deepEqual(createSearch().rank(FACTS, " ?! "), []);
});

test("a changed memory is read again, and warming gives way to other work", async () => {
  const search = createSearch();
  const item = { id: "a", content: "uses redis", created_at: "" };
  let turns = 0;
  const other = setInterval(() => { turns++; }, 0);
  await search.warm([item, ...Array.from({ length: 2000 }, (_, i) => ({ id: `n${i}`, content: `note ${i} about caching and queues`, created_at: "" }))]);
  clearInterval(other);
  assert.ok(turns > 0, "timers ran while it was reading");
  assert.equal(search.rank([item], "redis").length, 1);
  assert.equal(search.rank([{ ...item, content: "uses postgres" }], "redis").length, 0);
});
