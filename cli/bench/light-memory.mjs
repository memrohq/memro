// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// MEMRO_TEST_LIGHT_ASSETS points at a verified offline cache. The fixture
// directory is private, never an existing user's Memro home.
import { execFileSync } from "../src/child.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalMemory } from "../src/local.js";
import { openLightStore, lightDatabase } from "../src/light-store.js";
import { localModel, modelDir, unitVector } from "../src/light-model.js";
import { configureLight } from "../src/light-search.js";
import { vectorIndex } from "../src/light-vectors.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-light-eval-"));
const file = path.join(root, "local-memory.json");
const localProfile = localModel(process.env.MEMRO_LIGHT_MODEL);
const assets = process.env.MEMRO_TEST_LIGHT_ASSETS;
const stats = series => {
  const a = series.slice().sort((a, b) => a - b);
  return { p50: +a[Math.ceil(a.length / 2) - 1].toFixed(2), p95: +a[Math.ceil(a.length * .95) - 1].toFixed(2) };
};
const mb = n => +(n / 1048576).toFixed(1);

function exchanges(q) {
  const items = [], gold = new Set();
  for (const session of q.haystack_sessions) {
    for (let i = 0; i < session.length; i++) {
      const turn = session[i];
      let answer = turn.has_answer, text = (turn.role === "user" ? "User: " : "Assistant: ") + turn.content;
      if (turn.role === "user" && session[i + 1]?.role === "assistant") {
        const next = session[++i];
        text += "\nAssistant: " + next.content;
        answer ||= next.has_answer;
      }
      const chars = [...text];
      for (let j = 0; j < chars.length; j += 9500) {
        const content = chars.slice(j, j + 9500).join("");
        if (answer) gold.add(content);
        items.push({ id: String(items.length), content });
      }
    }
  }
  return { items, gold, query: q.question.slice(0, 500) };
}

async function ready(memory, size) {
  if (!memory.workerRunning && size) await memory.search({ query: "benchmark warmup" });
  const until = Date.now() + 3600000;
  while (memory.indexed < size && Date.now() < until) await delay(30);
  assert.equal(memory.indexed, size, "all vectors must be available");
}

async function evidence(data) {
  const subset = JSON.parse(fs.readFileSync(new URL("../../bench/longmemeval/subset_100.json", import.meta.url)));
  const questions = new Map(JSON.parse(fs.readFileSync(data)).map(q => [q.question_id, q]));
  const totals = { keyword: [0, 0, 0], hybrid: [0, 0, 0] };
  const timings = { keyword: [], hybrid: [] };
  let n = 0, saved = 0;
  for (const id of subset) {
    const { items, gold, query } = exchanges(questions.get(id));
    if (!gold.size) continue;
    const source = path.join(root, "case-" + n + ".json");
    const cache = process.env.MEMRO_LIGHT_REPLAY_DIR;
    const stored = cache && path.join(cache, "case-" + n + ".sqlite");
    if (stored && fs.existsSync(stored)) {
      fs.copyFileSync(stored, lightDatabase(source));
      const copy = openLightStore(source);
      try {
        assert.deepEqual(copy.records().map(m => m.content), items.map(m => m.content));
        assert.equal(copy.db.prepare("SELECT COUNT(*) AS n FROM vectors WHERE model=? AND version=? AND status='ready'").get(localProfile.model, localProfile.version).n, items.length);
      } finally { copy.close(); }
    } else fs.writeFileSync(source, JSON.stringify(items));
    const memory = createLocalMemory({ file: source });
    try {
      await ready(memory, items.length);
      const row = { id, notes: items.length };
      for (const mode of Object.keys(totals)) {
        const start = performance.now();
        const [, { results, search_mode }] = await memory.search({ query, mode, limit: 10 });
        timings[mode].push(performance.now() - start);
        if (mode === "hybrid") assert.equal(search_mode, mode, "query fell back to keyword search");
        row[mode] = [1, 5, 10].map((k, index) => {
          const found = new Set(results.slice(0, k).map(m => m.content).filter(s => gold.has(s)));
          const recall = found.size / gold.size;
          totals[mode][index] += recall;
          return recall;
        });
      }
      console.log(JSON.stringify(row));
    } finally { await memory.close(); }
    if (stored && !fs.existsSync(stored)) {
      fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
      fs.copyFileSync(lightDatabase(source), stored, fs.constants.COPYFILE_EXCL);
    }
    saved += items.length;
    if (++n === Number(process.env.MEMRO_LIGHT_CASES || 10)) break;
  }
  for (const mode of Object.keys(totals)) {
    console.log(JSON.stringify({ model: localProfile.model, n, saved, mode,
      recallAt1_5_10: totals[mode].map(total => +(total / n).toFixed(4)), ms: stats(timings[mode]) }));
  }
}

// A small, reproducible intent check. Each answer competes with every
// other note. Measure the English paraphrases and translations separately.
async function intents() {
  const cases = [
    ["Never deploy on Fridays.", "When can we release?", "¿Cuándo podemos publicar una nueva versión?"],
    ["Use pnpm for all package installations.", "How do I install dependencies?", "依存関係のインストールには何を使いますか？"],
    ["Database backups are retained for thirty days.", "How long do we keep database snapshots?", "Wie lange speichern wir Datenbanksicherungen?"],
    ["A refund requires approval from the finance lead.", "Who can authorize a refund?", "Qui doit autoriser un remboursement ?"],
    ["Send a text message when an invoice is overdue.", "How are customers notified about late payments?", "Como avisamos os clientes sobre contas em atraso?"],
    ["The staging environment runs in Frankfurt.", "Where is our preproduction server?", "हमारा परीक्षण सर्वर कहाँ है?"],
    ["Rotate signing keys every ninety days.", "How often should signing keys change?", "서명 키는 얼마나 자주 교체하나요?"],
    ["Nightly builds run at midnight UTC.", "What time does the nightly build start?", "A che ora inizia la compilazione notturna?"],
    ["The default branch is named trunk.", "Which branch should I target by default?", "Как называется основная ветка?"],
    ["Store profile pictures in object storage.", "Where do user avatars go?", "用户头像保存在哪里？"],
    ["The payroll dashboard requires a hardware security key.", "How do I sign in to see salary reports?", "¿Qué necesito para entrar al panel de nóminas?"],
    ["Run the checkout integration tests before merging.", "What tests are required before merge?", "Que faut-il tester avant de fusionner le code ?"],
  ];
  const memory = createLocalMemory({ file });
  try {
    for (const [content] of cases) memory.remember({ content });
    await ready(memory, cases.length);
    for (const language of [1, 2]) {
      const timings = [];
      const hits = { keyword: 0, hybrid: 0 };
      for (const row of cases) {
        for (const mode of Object.keys(hits)) {
          const start = performance.now();
          const [, { results, search_mode }] = await memory.search({ query: row[language], mode, limit: 1 });
          if (mode === "hybrid") assert.equal(search_mode, mode);
          if (mode === "hybrid") timings.push(performance.now() - start);
          if (results[0]?.content === row[0]) hits[mode]++;
        }
      }
      console.log(JSON.stringify({ model: localProfile.model, queries: cases.length, language: language === 1 ? "English" : "translated",
        top1: hits, hybridMs: stats(timings), peakRSSMiB: mb(process.resourceUsage().maxRSS * 1024),
        databaseBytes: fs.statSync(lightDatabase(file)).size, downloadBytes: localProfile.bytes }));
    }
  } finally { await memory.close(); }
}

async function fixture(size) {
  const store = openLightStore(file);
  const { model, version, dims } = localProfile;
  const insert = store.db.prepare("INSERT INTO vectors VALUES(?,?,?,?, 'ready',?)");
  const matrix = vectorIndex(dims);
  let seed = 546;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32 - .5;
  const query = unitVector(Float32Array.from({ length: dims }, random), dims);
  store.db.exec("BEGIN");
  for (let i = 0; i < size; i++) {
    const v = unitVector(Float32Array.from({ length: dims }, random), dims);
    // Exercise a full returned page, including the cost of cloning a hot
    // result. The seeded vectors measure scan throughput, not relevance.
    const content = i % 100 === 0 ? "The release window for version " + i + " opens after integration tests pass."
      : "project ledger record" + i;
    const seq = store.insert({ id: String(i), content, created_at: new Date(1700000000000 + i).toISOString() });
    insert.run(seq, model, version, dims, new Uint8Array(v.buffer));
    matrix.put(i, v);
  }
  store.db.exec("COMMIT");
  store.close();
  const scan = [];
  for (let i = -5; i < 50; i++) {
    const start = performance.now();
    assert.equal((await matrix.scores(query)).length, size);
    if (i >= 0) scan.push(performance.now() - start);
  }
  await matrix.close();
  fs.copyFileSync(lightDatabase(file), lightDatabase(process.argv[4]), fs.constants.COPYFILE_EXCL);
  console.log(JSON.stringify(stats(scan)));
}

async function scale(size) {
  // Keep synthetic vectors, the standalone scan and their high-water mark
  // out of the coordinator process entirely.
  const scan = JSON.parse(execFileSync(process.execPath, [process.argv[1], "fixture", String(size), file], { encoding: "utf8" }));
  const recall = [], repeated = [];
  const memory = createLocalMemory({ file });
  assert.equal(memory.workerRunning, false);
  const startupRSSMiB = mb(process.memoryUsage.rss());
  try {
    await ready(memory, size);
    for (let i = -5; i < 50; i++) {
      const start = performance.now();
      const result = await memory.search({ query: "when can we release version " + (100 + i) });
      assert.equal(result[0], 200);
      assert.equal(result[1].search_mode, "hybrid");
      assert.equal(result[1].results.length, 10);
      if (i >= 0) recall.push(performance.now() - start);
      const again = performance.now();
      const repeat = await memory.search({ query: "when can we release version " + (100 + i) });
      if (i >= 0) repeated.push(performance.now() - again);
      assert.deepEqual(repeat, result);
    }
    const end = Date.now();
    while (memory.workerRunning && Date.now() - end < 75000) await delay(250);
    assert.equal(memory.workerRunning, false, "worker did not exit after idle timeout");
    console.log({ size, scan, startupRSSMiB, idleRSSMiB: mb(process.memoryUsage.rss()), idleSeconds: (Date.now() - end) / 1000, recall: stats(recall), repeated: stats(repeated), peakRSSMiB: mb(process.resourceUsage().maxRSS * 1024),
      databaseMiB: mb(fs.statSync(lightDatabase(file)).size) });
  } finally { await memory.close(); }
}

try {
  assert.ok(assets, "Set MEMRO_TEST_LIGHT_ASSETS to the verified model directory");
  fs.cpSync(assets, modelDir(root, localProfile.model), { recursive: true });
  await configureLight(root, { provider: "local", model: localProfile.model }, async () => {});
  if (process.argv[2] === "fixture") await fixture(Number(process.argv[3]));
  else if (process.argv[2] === "intents") await intents();
  else if (process.argv[2] === "evidence") await evidence(process.argv[3]);
  else await scale(Number(process.argv[2] || 10000));
} finally { fs.rmSync(root, { recursive: true, force: true }); }
