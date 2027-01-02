// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startBlood } from "../test-support/blood.js";
import { createLocalMemory } from "../src/local.js";

import { fitRecallBudget } from "../src/recall-budget.js";

for (const engine of ["Node", "Blood"]) test(engine + " fits whole ranked results in a UTF-8 budget", {
  skip: engine === "Blood" && !process.env.MEMRO_BLOOD_TEST_BINARY,
}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-budget-"));
  const dir = path.join(home, ".memro");
  const file = path.join(dir, "local-memory.json");
  const stops = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 8 });
  });
  fs.mkdirSync(dir);
  const seed = createLocalMemory({ file });
  for (const [content, saved_by] of [
    ['orbit "東京"  \r\napproved', "A"], ['orbit "東京"\napproved', "A"],
    ['orbit "東京"\napproved', "B"], ['orbit "東京"\nnot approved', "A"],
    ["orbit " + "x".repeat(3000), "C"],
  ]) assert.equal(seed.remember({ content, saved_by })[0], 200);
  // Three close matches in one session compete with another dated source.
  const sessionA = "00000000-0000-4000-8000-000000000001";
  const sessionB = "00000000-0000-4000-8000-000000000002";
  for (const [content, session_id] of [
    ["kiln sensor ceramic", sessionA], ["kiln sensor thermal", sessionA],
    ["kiln sensor silicon", sessionA], ["kiln output ceramic", sessionB],
  ]) assert.equal(seed.remember({ content, session_id })[0], 200);
  await seed.close();
  let search;
  if (engine === "Blood") {
    const { port, token } = await startBlood(home, false, stops);
    assert.ok(port > 0 && port !== 47817);
    search = async args => {
      const res = await fetch("http://127.0.0.1:" + port + "/search?" + new URLSearchParams(args),
        { headers: {Authorization: "Bearer " + token}, signal: AbortSignal.timeout(5000) });
      return [res.status, await res.json()];
    };
  } else {
    const mem = createLocalMemory({ file });
    stops.push(() => mem.close());
    search = args => mem.search(args);
  }
  const args = { query: "orbit", mode: "keyword" };
  const [, { results }] = await search(args);
  assert.equal(results.length, 5);
  for (const tokens of [16, 64, 110, 180, 256, 2000]) {
    const [status, packed] = await search({ ...args, token_budget: String(tokens) });
    assert.equal(status, 200);
    const expected = fitRecallBudget(results, tokens);
    assert.deepEqual(packed, expected);
    assert.ok(Buffer.byteLength(JSON.stringify(packed)) <= tokens * 4);
    if (tokens === 16) assert.deepEqual(packed, {results: [], budget_exceeded: true});
    if (tokens === 2000) assert.equal(packed.results.length, 4);
  }
  const query = { query: "kiln sensor", mode: "keyword" };
  const [, { results: ranked }] = await search(query);
  assert.deepEqual(ranked.map(row => row.session_id), [sessionA, sessionA, sessionA, sessionB]);
  const expected = { results: [ranked[0], ranked[1], ranked[3]], budget_exceeded: true };
  // Native JSON may spell the integral similarity as 1.0 instead of 1.
  const tokens = Math.ceil(Buffer.byteLength(JSON.stringify(expected)) / 4) + 2;
  const [, actual] = await search({ ...query, token_budget: String(tokens) });
  assert.deepEqual(actual, expected);
  assert.ok(Buffer.byteLength(JSON.stringify(actual)) <= tokens * 4);
  assert.deepEqual((await search({ ...query, token_budget: "2000" }))[1].results, ranked);
  for (const bad of ["", "15", "1.5", "-1", "1000001", "x"]) {
    assert.equal((await search({ ...args, token_budget: bad }))[0], 400, bad);
  }
});

// Both real coordinators see the same saves and searches. The tiny fixture
// measures only explicit opposite rules, not arbitrary natural language.
for (const engine of ["Node", "Blood"]) test(engine + " links opposite rules only within the same scope, with both sides in one budget", {
  skip: engine === "Blood" && !process.env.MEMRO_BLOOD_TEST_BINARY,
}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "rules-735-"));
  const dir = path.join(home, ".memro");
  const file = path.join(dir, "local-memory.json");
  const stops = [];
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 8 });
  });
  fs.mkdirSync(dir);
  async function open() {
    if (engine === "Node") {
      const db = createLocalMemory({ file });
      stops.push(() => db.close());
      return async (body, query) => (await (body ? db.remember(body) : db.search(query)))[1];
    }
    const { port, token } = await startBlood(home, false, stops);
    assert.ok(port > 0 && port !== 47817);
    return async (body, query) => {
      const route = body ? "/memory" : "/search?" + new URLSearchParams(query);
      const res = await fetch("http://127.0.0.1:" + port + route, {
        method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(res.status, 200);
      return res.json();
    };
  }
  let call = await open();
  const save = (content, project_id = "shop", memory_type = "semantic") => call({ content, project_id, memory_type });
  const search = (opts = {}) => call(null, { mode: "keyword", query: "checkout", project_id: "shop", ...opts });
  await save("Always use legacy");
  assert.equal((await save("Never use legacy")).possible_contradiction, undefined);
  await stops.pop()();
  fs.writeFileSync(path.join(dir, "check-contradictions"), "");
  call = await open();
  const older = await save("Always use checkout.");
  for (const args of [
    ["Never use checkout", "other"], ["Never use checkout", ""], ["Never use checkout", "shop", "profile"],
    ["Never use checkout locally"], ["Never use Checkout"], ["Never use checkout?"],
    ["We never use checkout"], ["Never use checkout\nexcept on Monday"],
  ]) {
    assert.equal((await save(...args)).possible_contradiction, undefined, args.join(" "));
  }
  const newer = await save("never use checkout!");
  assert.equal(newer.possible_contradiction, older.id);
  await stops.pop()();
  call = await open();
  const { results } = await search({ limit: "50" });
  const oldHit = results.find(r => r.id === older.id), newHit = results.find(r => r.id === newer.id);
  assert.equal(oldHit.contradiction.id, newer.id);
  assert.equal(oldHit.contradiction.relative, "newer");
  assert.equal(newHit.contradiction.id, older.id);
  assert.equal(newHit.contradiction.relative, "older");
  assert.equal(newHit.contradiction.content, oldHit.content);
  assert.equal(results.filter(r => r.contradiction).length, 2);
  const one = await search({ query: "always checkout", limit: "1" });
  assert.equal(one.results[0].contradiction.content, "never use checkout!");
  assert.deepEqual(await search({ token_budget: "16" }), { results: [], budget_exceeded: true });
  const reverse = await save("Always use checkout");
  assert.equal(reverse.possible_contradiction, newer.id);
  assert.equal((await save("Always use checkout")).possible_contradiction, undefined);
});

for (const engine of ["Node", "Blood"]) test(engine + " duplicate preview, explicit confirmation and receipt-safe history", {
  skip: engine === "Blood" && !process.env.MEMRO_BLOOD_TEST_BINARY,
}, async t => {
  const { spawnSync } = await import("../src/child.js");
  const { fileURLToPath } = await import("node:url");
  const { openLightStore, acquireWriter } = await import("../src/light-store.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(),"duplicates-"));
  const dir = path.join(home,".memro"), file = path.join(dir,"local-memory.json");
  const stops = [];
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
    fs.rmSync(home,{recursive:true,force:true,maxRetries:8});
  });
  const store = openLightStore(file);
  fs.writeFileSync(path.join(dir,"credentials.json"),'{"mode":"local"}');
  const add = (id, content, extra={}) => store.insert({id,content,project_id:"shop",memory_type:"semantic",
    created_at:"2025-01-01T00:00:00.000Z",...extra});
  add("one","Checkout runs nightly.");
  add("two","checkout   runs nightly");
  add("three","Checkout runs nightly!");
  add("other","Checkout runs nightly.",{project_id:"other"});
  add("global","Checkout runs nightly.",{project_id:""});
  add("team","Checkout runs nightly.",{team_id:"foreign"});
  add("negative","Checkout never runs nightly.");
  add("type","Checkout runs nightly.",{memory_type:"profile"});
  const bytes = db => db.prepare("SELECT record FROM notes ORDER BY seq").all().map(r=>r.record);
  const original = bytes(store.db);
  store.close();
  const invoke = (...args) => {
    const cmd = engine === "Node" ? process.execPath : process.env.MEMRO_BLOOD_TEST_BINARY;
    const prefix = engine === "Node" ? [fileURLToPath(new URL("../bin/memro.js",import.meta.url))] : [];
    return spawnSync(cmd,[...prefix,"duplicates","shop",...args],{cwd:home,timeout:12000,encoding:"utf8",
      env:{HOME:home,USERPROFILE:home,MEMRO_HOME:home,MEMRO_KEYCHAIN:"off",SystemRoot:process.env.SystemRoot,PATH:""}});
  };
  const preview = () => {
    const out = invoke();
    assert.equal(out.status,0,out.stderr);
    return JSON.parse(out.stdout).map(p=>[p.older.id,p.newer.id]);
  };
  assert.deepEqual(preview(),[["one","three"],["two","three"]]);
  for (const pair of [["other","three"],["one","two"],["team","three"],["one","negative"],["three","one"]]) {
    assert.notEqual(invoke("--confirm",...pair).status,0);
  }
  const unlock = acquireWriter(dir);
  try { assert.notEqual(invoke("--confirm","one","three").status,0); } finally { unlock(); }
  assert.deepEqual(preview(),[["one","three"],["two","three"]]);
  for (const id of ["one","two"]) {
    const result = invoke("--confirm",id,"three");
    assert.equal(result.status,0,result.stderr);
    assert.notEqual(invoke("--confirm",id,"three").status,0);
  }
  assert.deepEqual(preview(),[]);
  const verify = openLightStore(file);
  try { assert.deepEqual(bytes(verify.db), original); } finally { verify.close(); }
  const db = createLocalMemory({file});
  try {
    const [,data] = await db.search({project_id:"shop",query:"checkout"});
    assert.deepEqual(data.results.filter(r=>["one","two","three"].includes(r.id)).map(r=>r.id),["three"]);
  } finally { await db.close(); }
  if (engine === "Blood") {
    const {port,token} = await startBlood(home,false,stops);
    assert.ok(port>0 && port!==47817);
    const res = await fetch("http://127.0.0.1:"+port+"/search?query=checkout&project_id=shop",{
      headers:{Authorization:"Bearer "+token},signal:AbortSignal.timeout(5000)});
    assert.deepEqual((await res.json()).results.filter(r=>["one","two","three"].includes(r.id)).map(r=>r.id),["three"]);
  }
});

test("a skipped or oversized memory cannot reserve a session's place", () => {
  const rows = [
    { content: "A".repeat(800), session_id: "a" },
    { content: "retired", session_id: "a", superseded_by: "later" },
    { content: "opening", session_id: "b" },
    { content: "closing", session_id: "b" },
    { content: "reading", session_id: "a" },
  ];
  const expected = { results: [rows[2], rows[4]], budget_exceeded: true };
  const budget = Math.ceil(Buffer.byteLength(JSON.stringify(expected)) / 4);
  assert.deepEqual(fitRecallBudget(rows, budget), expected);
  const ungrouped = rows.map(({content}) => ({content}));
  assert.deepEqual(fitRecallBudget(ungrouped, budget).results, ungrouped.slice(1, 4));
});

test("a distant session cannot displace the second-ranked hit", () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({
    session_id: i < 49 ? "a" : "b", content: String(i).padStart(2, "0"),
  }));
  const expected = { results: rows.slice(0, 2), budget_exceeded: true };
  const budget = Math.ceil(Buffer.byteLength(JSON.stringify(expected)) / 4);
  assert.deepEqual(fitRecallBudget(rows, budget), expected);
});

test("a long alternate hit cannot reduce session coverage or break a tie", () => {
  const rows = ["a", "a", "b", "c", "d"].map((session_id, i) => ({ session_id, content: String(i) }));
  // The long hit fits only if we defer the second hit from A. With
  // four candidates that ties the session count. With five it loses D.
  const width = Buffer.byteLength(JSON.stringify(rows[0])) + 1;
  for (const n of [4, 5]) {
    const expected = { results: [rows[0], rows[1], ...rows.slice(3, n)], budget_exceeded: true };
    const budget = Math.ceil(Buffer.byteLength(JSON.stringify(expected)) / 4);
    rows[2].content = "b".repeat((n - 3) * width - 5);
    assert.deepEqual(fitRecallBudget(rows.slice(0, n), budget), expected);
  }
});

for (const engine of ["Node", "Blood"]) test(engine + " keeps a near-match rule under a tight budget without changing ordinary relevance", {
  skip: engine === "Blood" && !process.env.MEMRO_BLOOD_TEST_BINARY,
}, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-importance-"));
  const stops = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 8 });
  });
  fs.mkdirSync(path.join(home, ".memro"));
  let save, search;
  if (engine === "Blood") {
    const { port, token } = await startBlood(home, false, stops);
    const send = async (route, body) => {
      const response = await fetch("http://127.0.0.1:" + port + route, {
        method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    save = row => send("/memory", row);
    search = args => send("/search?" + new URLSearchParams(args));
  } else {
    const mem = createLocalMemory({ file: path.join(home, ".memro", "local-memory.sqlite") });
    stops.push(() => mem.close());
    save = row => assert.equal(mem.remember(row)[0], 200);
    search = async args => (await mem.search(args))[1];
  }
  const query = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
  await save({ content: query, memory_type: "episodic", project_id: "shop" });
  await save({ content: query.replace(" kappa", ""), memory_type: "profile", project_id: "shop" });
  await save({ content: query, importance: 3, project_id: "other" });
  const args = { query, mode: "keyword", project_id: "shop" };
  const full = await search(args);
  assert.deepEqual(full.results.map(r => r.importance), [1, 3]);
  const budget = Math.ceil((Math.max(...full.results.map(r => Buffer.byteLength(JSON.stringify(r)))) + 45) / 4);
  const cut = await search({ ...args, token_budget: String(budget) });
  assert.equal(cut.budget_exceeded, true);
  assert.deepEqual(cut.results.map(r => r.importance), [3]);
  assert.deepEqual((await search(args)).results, full.results);
});
