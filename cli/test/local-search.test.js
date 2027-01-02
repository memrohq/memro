// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSearch, embeddingQuery, relativeDay, stem } from "../src/local-search.js";

test("a calendar boundary does not boost the day being excluded", () => {
  for (const query of ["flights before today?", "books since yesterday", "not today", "today and yesterday",
    "launch videos except for today", "videos not from today", "between yesterday and Friday", "yesterday to Friday",
    "exports/today/report.txt", "read today.txt"]) assert.equal(relativeDay(query), undefined, query);
  assert.equal(relativeDay("exports from yesterday"), "yesterday");
  assert.equal(relativeDay("which videos did we finish today?"), "today");
  const now = new Date(2026, 11, 30, 12).getTime();
  const items = [28, 29, 30].map(day => ({
    id: String(day), content: day === 28 ? "Launch videos" : "Launch videos and draft artwork",
    created_at: new Date(2026, 11, day, 12).toISOString(),
  }));
  const search = createSearch({ immutable: true });
  assert.equal(search.rank(items, "launch videos yesterday", { now })[0].id, "29");
  assert.equal(search.rank(items, "launch videos before yesterday", { now })[0].id, "28");
});

test("a bare filename with spaces keeps location terms and original coverage", () => {
  const items = ["folder notes.txt handles uploads and checks size limits", "notes.txt helpers"]
    .map((content, i) => ({ id: String(i), content }));
  const search = createSearch();
  assert.deepEqual(search.rank(items, "folder notes.txt"), search.rank(items, "./folder notes.txt"));
  assert.equal(search.rank(items, "folder notes.txt")[0].id, "0");
});

test("personal questions prefer the user's account to repeated suggestions", () => {
  const rows = [
    { id: "reported", content: "User: I bought a green tent.\nAssistant: Thanks for the update." },
    { id: "suggested", content: "User: Help me pack.\nAssistant: Try a green tent. A green tent is practical." },
    { id: "hidden", content: "User: I bought a green tent.", project_id: "other" },
  ];
  const search = createSearch();
  for (const semantic of [undefined, [0.8, 0.81, 1]]) {
    const options = { project: "camp", semantic };
    const query = "Did I buy a green tent?";
    const results = search.rank(rows, query, options);
    assert.deepEqual(results.map(x => x.id), ["reported", "suggested"]);
    assert.deepEqual(search.rank(rows, query, { ...options, limit: 1 }), results.slice(0, 1));
  }
});

test("proximity affects questions without changing literal lookups or hook coverage", () => {
  const filler = "distant ".repeat(25);
  const rows = [
    { id: "apart", content: "summer " + filler + "festival", created_at: "2026-06-30" },
    { id: "near", content: "summer festival " + filler, created_at: "2026-06-29" },
  ];
  const search = createSearch();
  const hit = search.rank(rows, "Which summer festival?", { limit: 1 })[0];
  assert.equal(hit.id, "near");
  assert.equal(hit.similarity, 1);
  assert.equal(search.rank(rows, "events/summer festival.txt")[0].id, "apart");
  assert.equal(search.rank(rows, "summer festival")[0].id, "apart");
});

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

test("project preference applies before the limit and never rescues obsolete facts", () => {
  const items = [
    { id: "a", content: "invoice limits", project_id: "shop", created_at: "2025-01-01" },
    { id: "b", content: "invoice limits", created_at: "2026-01-01" },
    ...[{ is_superseded: true }, { superseded_by: "a" }, { replaced_by: "a" }, { inactive_reason: "expired" }]
      .map((fields, i) => ({ ...fields, id: "old" + i, project_id: "shop", content: "invoice limits", created_at: "2026-02-01" })),
  ];
  const index = createSearch();
  assert.deepEqual(index.rank(items, "invoice", { project: "shop", limit: 1 }).map(m => m.id), ["a"]);
  assert.deepEqual(index.rank(items, "invoice").map(m => m.id), ["b", "a"]);
});

test("a visible same-project replacement suppresses only the target in its own scope", () => {
  const search = createSearch();
  const old = { id: "old", content: "deploy on Friday", project_id: "shop" };
  const update = { id: "new", content: "deploy on Monday", project_id: "shop", replaces: old.id };
  assert.deepEqual(search.rank([old, update], "deploy").map(m => m.id), ["new"]);
  for (const other of [{ project_id: "bank" }, { fact_status: "cancelled" }, { valid_from: "2999-01-01" }]) {
    assert.equal(search.rank([old, { ...update, ...other }], "Friday")[0].id, "old");
  }
});

test("limited results preserve complete ranking, stable ties and fuzzy similarity", () => {
  const search = createSearch();
  const items = Array.from({ length: 300 }, (_, i) => ({
    id: String(i), content: ["deploy cartTotal", "deployment cartTotal", "deploy invoices", "deploys invoice"][i % 4],
    created_at: "2026-01-0" + (i % 7 + 1),
  }));
  for (const query of ["deploy", "invoiec", "cartTotal deploy", "deploym invoices"]) {
    const all = search.rank(items, query);
    for (const limit of [1, 10, 50]) assert.deepEqual(search.rank(items, query, { limit }), all.slice(0, limit));
  }
});

test("embedding queries keep the topic and leave literal dates and paths alone", () => {
  assert.equal(embeddingQuery("invoice rounding as of 2024-02-29"), "invoice rounding");
  assert.equal(embeddingQuery("What was true on 2024-02-29 for invoices?"), "for invoices?");
  assert.equal(embeddingQuery("What was true on 2024-02-29?"), "");
  for (const query of ["invoices as of 2023-02-29", "invoices as of 2020-01-01 to 2024-02-29",
    "docs/invoices as of 2020-01-01.txt", "release policy"]) assert.equal(embeddingQuery(query), query);
});

test("date-only snapshots leave a complete Light index asleep", async t => {
  const { openLightStore, sqliteAvailable } = await import("../src/light-store.js");
  if (!sqliteAvailable()) return t.skip("needs node:sqlite");
  const { localProfile } = await import("../src/light-model.js");
  const { configureLight } = await import("../src/light-search.js");
  const { createLocalMemory } = await import("../src/local.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-snapshot-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "local-memory.json");
  await configureLight(root, { provider: "local" }, async () => {});
  const db = openLightStore(file);
  try {
    const { model, version, dims } = localProfile;
    const seq = db.insert({ id: "rule", content: "Store integer cents", project_id: "shop", created_at: "2024-02-29" });
    db.db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?)").run(seq, model, version, dims, "ready", new Uint8Array(dims * 4));
  } finally { db.close(); }
  const memory = createLocalMemory({ file });
  try {
    assert.equal(memory.supportsEmbeddings, true);
    assert.equal(memory.workerRunning, false);
    for (const [day, ids] of [["29", ["rule"]], ["28", []]]) {
      const result = memory.search({ query: "What was true on 2024-02-" + day + "?", project_id: "shop" });
      assert.equal(memory.workerRunning, false);
      assert.deepEqual(result[1].results.map(m => m.id), ids);
      assert.equal(result[1].search_mode, undefined);
    }
  } finally { await memory.close(); }
});

test("historical recall resolves corrections at UTC day end without reusing present visibility", () => {
  const items = [
    { id: "a", content: "Invoices in dollars", created_at: "2024-02-29T23:59:59.999Z", project_id: "shop" },
    { id: "b", content: "Invoices in cents", created_at: "2024-03-01T01:00:00+01:00", project_id: "shop", replaces: "a" },
    { id: "c", content: "Invoices in euros", created_at: "2024-02-01", project_id: "bank", replaces: "a" },
  ];
  for (const semantic of [undefined, [0.6, 1, 1]]) {
    const index = createSearch({ immutable: true });
    const ids = query => index.rank(items, query, { project: "shop", semantic, limit: 1 }).map(m => m.id);
    assert.deepEqual(ids("invoices"), ["b"]);
    assert.deepEqual(ids("invoices as of 2024-02-29"), ["a"]);
    assert.deepEqual(ids("invoices"), ["b"]);
    assert.deepEqual(ids("What was true on 2024-02-28 for invoices?"), []);
    assert.deepEqual(ids("What was true on 2024-02-29 for invoices?"), ["a"]);
    assert.deepEqual(ids("invoices as of 2024-03-01"), ["b"]);
    for (const literal of ["invoices as of 2023-02-29", "invoices as of 2020-01-01 to 2024-02-29",
      "docs/invoices as of 2020-01-01.txt"]) assert.deepEqual(ids(literal), ["b"], literal);
  }
});

test("a date-only snapshot orders effective facts and respects validity bounds before deduplication", () => {
  const items = [
    { id: "late", content: "Invoice policy", valid_from: "2024-02-29T23:59:59.999Z" },
    { id: "copy", content: "Invoice policy", event_date: "2024-02-27" },
    { id: "global", content: "Shared", document_date: "2024-02-26", valid_until: "2024-03-01" },
    { id: "expired", valid_from: "2023-01-01", valid_until: "2024-02-29T23:59:59.999Z" },
    { id: "plan", valid_from: "2023-01-01", fact_status: "planned", replaces: "late" },
    { id: "invalid", valid_from: "invalid" },
  ].map(m => ({ content: m.id, created_at: "2024-04-01", ...m }));
  const found = createSearch().rank(items, "What was true on 2024-02-29?", { distinct: true, limit: 2 });
  assert.deepEqual(found.map(m => [m.id, m.similarity]), [["late", 0], ["global", 0]]);
});

test("local MCP-style saves can explicitly correct an earlier memory across restart", async (t) => {
  const { createLocalMemory } = await import("../src/local.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-correction-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "local-memory.json");
  let now = Date.parse("2024-01-01");
  const store = createLocalMemory({ file, now: () => now });
  const save = (project_id, content) => store.remember({ project_id, content })[1].id;
  const id = save("shop", "Invoices round to dollars");
  save("bank", `Replaces ${id}: Invoices round to euros`);
  assert.equal(store.search({ query: "dollars" })[1].results.length, 1);
  now = Date.parse("2024-01-02");
  save("shop", `Replaces ${id}: Invoices round to cents`);
  const reopened = createLocalMemory({ file });
  const past = reopened.search({ query: "invoices as of 2024-01-01", project_id: "shop" })[1].results;
  assert.deepEqual(past.map(m => [m.id, m.similarity]), [[id, 1]]);
  assert.deepEqual(reopened.search({ query: "dollars", project_id: "shop" })[1].results, []);
  assert.equal(reopened.search({ query: "invoices", project_id: "shop" })[1].results.length, 1);
  assert.equal(reopened.search({ query: "euros", project_id: "bank" })[1].results.length, 1);
  store.close();
  reopened.close();
});

test("bounded ranking matches a full stable sort after project boosts and corrections", () => {
  const search = createSearch();
  const items = Array.from({ length: 1024 }, (_, i) => ({
    id: String(i),
    content: ["invoice fee", "invoice fee fee", "invoice tax", "fee refund", "invoice fee tax"][i % 5],
    created_at: new Date(1700000000000 + (i * 7919 % 23) * 1000).toISOString(),
    project_id: ["shop", "", "shop", "bank"][i % 4],
    ...(i % 31 === 0 && { inactive_reason: "obsolete" }),
    ...(i % 17 === 0 && i > 4 && { replaces: String(i - 4) }),
  }));
  for (const project of ["", "shop", "bank"]) {
    for (const query of ["fee", "invoiec", "invoice tax fee", "refund", "missing"]) {
      const all = search.rank(items, query, { project });
      for (const limit of [0, 1, 2, 5, 10, 49, 50, 5000]) {
        assert.deepEqual(search.rank(items, query, { project, limit }), all.slice(0, limit),
          JSON.stringify({ query, project, limit }));
      }
    }
  }
});

test("cached terms follow project, time, edits and reordered rows without hiding fuzzy hits", async () => {
  const search = createSearch();
  const items = [
    { id: "global", content: "deployments" },
    { id: "bank", content: "deployment", project_id: "bank" },
    { id: "alt", content: "deplyoment", project_id: "shop", valid_until: "2026-02-01" },
  ];
  await search.warm(items);
  const ids = (project, month) => search.rank(items, "deplyoment",
    { project, now: Date.parse("2026-" + month + "-10") }).map(m => m.id);
  assert.deepEqual(ids("shop", "01"), ["alt"]);
  assert.deepEqual(ids("shop", "02"), ["global"]);
  assert.deepEqual(ids("", "02"), ["global", "bank"]);
  items.reverse();
  assert.deepEqual(ids("", "02"), ["bank", "global"]);
  items[1].content = "different";
  assert.deepEqual(ids("bank", "02"), ["global"]);
  search.forget("global");
  items.pop();
  assert.deepEqual(ids("bank", "02"), []);
  items.push({ id: "next", content: "deployment" });
  assert.deepEqual(ids("bank", "02"), ["next"]);
});

test("prefix and typo buckets preserve multiple spellings, leading edits and swaps", () => {
  const items = ["router", "routed", "routes", "routez", "routezz", "routez router routed"].map((content, id) => ({ content, id }));
  const search = createSearch({ immutable: true });
  assert.deepEqual(search.rank(items, "routeq").map(m => m.id).sort(), [0, 1, 2, 3, 5]);
  for (const query of ["xouter", "outer", "oruter", "ruoter", "routre", "rxouter"]) {
    assert.ok(search.rank(items, query).some(m => m.id === 0), query);
  }
});

test("immutable histories invalidate visibility across writes, corrections, time and projects", () => {
  const search = createSearch({ immutable: true });
  const items = [{ id: "first", content: "invoice", project_id: "shop" }];
  const updated = [...items, { id: "second", replaces: "first", content: "refund", project_id: "shop", valid_from: "2026-05-01" }];
  assert.equal(search.rank(items, "invoice").length, 1);
  assert.equal(search.rank(items, "invoice", { project: "bank" }).length, 0);
  assert.equal(search.rank(updated, "invoice", { now: 0 }).length, 1);
  assert.equal(search.rank(updated, "invoice", { now: Date.parse("2026-06-01") }).length, 0);
  assert.equal(search.rank(updated, "refund", { now: 0 }).length, 0);
});

test("appending to a warm snapshot matches a fresh ranking through corrections and project changes", () => {
  const search = createSearch({ immutable: true });
  let items = [{ id: "first", content: "invoice", project_id: "shop", created_at: "2026-05-01T00:00:00.000Z" }];
  const check = (project = "shop", now = 0) => {
    for (const q of ["invoice", "invoiec refund", "fee", "release"]) {
      const opts = { now, project, limit: 10 };
      assert.deepEqual(search.rank(items, q, opts), createSearch().rank(items, q, opts));
    }
  };
  const add = item => {
    const previous = items;
    items = [...items, { created_at: "2026-05-02T00:00:00.000Z", ...item }];
    search.appended(previous, items);
  };
  check();
  for (let n = 0; n < 90; n++) {
    add({ id: "new" + n, project_id: ["", "shop", "bank"][n % 3], content: n % 2 ? "invoice fee" : "refund refund" });
    if (n % 29 === 0) check();
  }
  check("bank");
  add({ id: "correction", replaces: "first", project_id: "shop", content: "release" });
  check();
  add({ id: "future", valid_from: "2027-05-01", content: "invoice refund" });
  check();
  check("shop", Date.UTC(2028, 1));
  add({ id: "import", content: "invoice", created_at: "2025" });
  check();
});

test("two subject words in a connector title outweigh the same words in passing without changing hook coverage", () => {
  const item = (id, title, body) => ({ id, project_id: "cart", created_at: "2026-01-01T00:00:00.000Z",
    content: "[GitHub store/cart#" + id + " · " + title + "]\nPull request · State: merged\n" + body });
  const items = [item("11", "Release checklist", "Invoice rounding"), item("12", "Invoice rounding", "Release checklist"),
    { ...item("13", "Invoice rounding", "Invoice rounding"), project_id: "other" },
    { ...item("14", "Invoice rounding", "Invoice rounding"), is_superseded: true }];
  const index = createSearch({ immutable: true });
  for (const semantic of [undefined, items.map(() => 0.75)]) {
    const options = { project: "cart", semantic, explain: true };
    const hits = index.rank(items, "What is invoice rounding?", options);
    assert.deepEqual(hits.map(r => r.id), ["12", "11"]);
    assert.equal(hits[0].similarity, hits[1].similarity);
    assert.deepEqual(hits[0].matched, hits[1].matched);
    assert.equal(index.rank(items, "invoice rounding", options)[0].id, "11");
    assert.equal(index.rank(items, "What is rounding?", options)[0].id, "11");
    assert.equal(index.rank(items, "What is the release checklist?", options)[0].id, "11");
  }
});

test("repeated passage ranking stays fresh across corrections, edits, queries and cache eviction", () => {
  const index = createSearch();
  const rows = Array.from({ length: 560 }, (_, i) => ({ id: String(i), content: "module" + i + " invalidates cached receipts" }));
  const check = query => {
    const opts = { limit: 3, explain: true };
    assert.deepEqual(index.rank(rows, query, opts), createSearch().rank(rows, query, opts));
  };
  for (let i = 0; i < rows.length; i += 20) {
    const group = rows.slice(i, i + 20).map(r => "module" + r.id);
    check("What about " + group.join(" ") + "?");
  }
  check("What invalidates cached receipts for module0?");
  rows[0].content = "User: Keep module0 local\nAssistant: Consider cached receipts";
  rows[1].is_superseded = true;
  check("What did I say about module0 and cached receipts?");
  index.forget();
  check("What about local receipts?");
});

test("scoped recall keeps a complete project answer ahead of repeated global terms (#492)", () => {
  const query = "push notification retry";
  const notes = Array.from({ length: 8 }, (_, i) => ({
    id: "bench-" + i, project_id: "", created_at: "2024-01-01T00:00:00.000Z",
    content: "Push notification retry benchmark " + i + ": notification delivery retry timings for the push service.",
  }));
  const current = { id: "current", project_id: "shop", created_at: "2027-01-01T00:00:00.000Z",
    content: "Push notification retry policy: we decided to retry once on a 410 because the device token may have rotated." };
  notes.push(current, { ...current, id: "other", project_id: "other", content: query },
    { ...current, id: "expired", valid_until: "2025-01-01", content: query });
  const index = createSearch({ immutable: true });
  for (const semantic of [null, notes.map(() => 0.75)]) {
    const top = (q, project = "shop") => index.rank(notes, q, {
      project, limit: 1, semantic, now: Date.UTC(2027, 0, 2), explain: true,
    })[0];
    assert.equal(top(query).id, "current");
    assert.equal(top(query).similarity, 1);
    assert.match(top(query + " benchmark").id, /^bench-/);
    assert.match(top("notification").id, /^bench-/);
    assert.match(top(query, "unrelated").id, /^bench-/);
    assert.equal(top(query, "other").id, "other");
  }
});
