// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Precision and recall of semantic conflict warnings (#292). Each case is a
// base commit and two agents' branches with a planted conflict, or a planted
// change that must stay quiet. The real CLI scanner reads the branches and the
// real server matcher compares them. No model, account or database is used.
//
//   node bench/coordination/semantic.mjs [--out results.json] [--check]
//
// --check fails when recall is under 90% or more than 5% of the quiet cases
// get a high-severity warning (the targets set in #292).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// The server's conflict matcher runs as a Go test: say so up front instead of
// failing after the scans.
if (!process.argv.includes("--local-matchers")) try { execFileSync("go", ["version"], { stdio: "ignore" }); } catch {
  console.error("This benchmark needs Go 1.26 or newer: https://go.dev/dl");
  process.exit(1);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Each language: a library, a caller in another file, and how to write each change.
const LANGS = {
  js: {
    lib: "src/price.js", moved: "src/money/price.js", caller: "src/cart.js", other: "tools/price.js", otherCaller: "tools/report.js",
    base: "export function total(items) {\n  return items.length;\n}\n\nexport function tax(amount) {\n  return amount * 2;\n}\n",
    signature: ["total(items)", "total(items, currency)"], rename: ["function total(", "function grandTotal("],
    remove: "export function total(items) {\n  return items.length;\n}\n\n", body: ["return items.length;", "return items.length + 0;"],
    call: "import { total } from './price.js';\n\nexport function checkout(items) {\n  return total(items);\n}\n",
    importOnly: "import { total } from './price.js';\n\nexport const calculate = total;\n",
    callOther: "import { tax } from './price.js';\n\nexport function checkout(items) {\n  return tax(items.length);\n}\n",
    mention: "// total(items) used to live here\nexport const label = 'call total(items) later';\n",
  },
  ts: {
    lib: "src/price.ts", moved: "src/money/price.ts", caller: "src/cart.ts", other: "tools/price.ts", otherCaller: "tools/report.ts",
    base: "export function total(items: string[]): number {\n  return items.length;\n}\n\nexport function tax(amount: number): number {\n  return amount * 2;\n}\n",
    signature: ["total(items: string[])", "total(items: string[], currency: string)"], rename: ["function total(", "function grandTotal("],
    remove: "export function total(items: string[]): number {\n  return items.length;\n}\n\n", body: ["return items.length;", "return items.length + 0;"],
    call: "import { total } from './price';\n\nexport function checkout(items: string[]): number {\n  return total(items);\n}\n",
    importOnly: "import { total } from './price';\n\nexport const calculate = total;\n",
    callOther: "import { tax } from './price';\n\nexport function checkout(items: string[]): number {\n  return tax(items.length);\n}\n",
    mention: "// total(items) used to live here\nexport const label = 'call total(items) later';\n",
  },
  py: {
    lib: "shop/price.py", moved: "shop/money/price.py", caller: "shop/cart.py", other: "tools/price.py", otherCaller: "tools/report.py",
    base: "def total(items):\n    return len(items)\n\n\ndef tax(amount):\n    return amount * 2\n",
    signature: ["def total(items)", "def total(items, currency)"], rename: ["def total(", "def grand_total("],
    remove: "def total(items):\n    return len(items)\n\n\n", body: ["return len(items)", "return len(items) + 0"],
    call: "from shop.price import total\n\n\ndef checkout(items):\n    return total(items)\n",
    otherCall: "from tools.price import total\n\n\ndef report(items):\n    return total(items)\n",
    importOnly: "from shop.price import total\n\ncalculate = total\n",
    callOther: "from shop.price import tax\n\n\ndef checkout(items):\n    return tax(len(items))\n",
    mention: "# total(items) used to live here\nlabel = 'call total(items) later'\n",
    extra: { "shop/__init__.py": "", "tools/__init__.py": "" },
  },
  go: {
    lib: "price/price.go", moved: "money/price/price.go", caller: "cart/cart.go", other: "tools/price/price.go", otherCaller: "tools/report/report.go",
    base: "package price\n\nfunc Total(items []string) int {\n\treturn len(items)\n}\n\nfunc Tax(amount int) int {\n\treturn amount * 2\n}\n",
    signature: ["Total(items []string)", "Total(items []string, currency string)"], rename: ["func Total(", "func GrandTotal("],
    remove: "func Total(items []string) int {\n\treturn len(items)\n}\n\n", body: ["return len(items)", "return len(items) + 0"],
    call: "package cart\n\nimport \"example.com/shop/price\"\n\nfunc Checkout(items []string) int {\n\treturn price.Total(items)\n}\n",
    otherCall: "package report\n\nimport \"example.com/shop/tools/price\"\n\nfunc Report(items []string) int {\n\treturn price.Total(items)\n}\n",
    importOnly: "package cart\n\nimport \"example.com/shop/price\"\n\nvar Calculate = price.Total\n",
    callOther: "package cart\n\nimport \"example.com/shop/price\"\n\nfunc Checkout(items []string) int {\n\treturn price.Tax(len(items))\n}\n",
    mention: "package cart\n\n// price.Total(items) used to live here\nconst Label = \"call price.Total(items) later\"\n",
    extra: { "go.mod": "module example.com/shop\n\ngo 1.24\n" }, symbol: "Total",
  },
};

const swap = (text, [from, to]) => {
  if (!text.includes(from)) throw new Error(`case text is missing ${from}`);
  return text.replace(from, to);
};

/** type, whether a warning is expected, the shared base and each branch's files (null deletes one). */
function cases() {
  const out = [];
  for (const [lang, l] of Object.entries(LANGS)) {
    const symbol = l.symbol || "total";
    const base = { ...l.extra, [l.lib]: l.base, "README.md": "shop\n" };
    const add = (type, conflict, a, b, extraBase = {}) => out.push({ id: `${type}/${lang}`, type, lang, conflict, symbol, base: { ...base, ...extraBase }, a, b });
    const calls = { [l.caller]: l.call };
    add("signature change + new caller", true, { [l.lib]: swap(l.base, l.signature) }, calls);
    add("rename + new import", true, { [l.lib]: swap(l.base, l.rename) }, { [l.caller]: l.importOnly });
    add("removed export + new caller", true, { [l.lib]: swap(l.base, [l.remove, ""]) }, calls);
    add("deleted file + new caller", true, { [l.lib]: null }, calls);
    add("moved file + new caller", true, { [l.lib]: null, [l.moved]: l.base }, calls);

    add("body-only change", false, { [l.lib]: swap(l.base, l.body) }, calls);
    add("same name in another package", false, { [l.other]: swap(l.base, l.signature) }, calls, { [l.other]: l.base });
    add("other symbol of a changed file", false, { [l.lib]: swap(l.base, l.signature) }, { [l.caller]: l.callOther });
    add("name only in a comment or string", false, { [l.lib]: swap(l.base, l.signature) }, { [l.caller]: l.mention });
    add("unrelated edits", false, { [l.lib]: swap(l.base, l.signature) }, { "README.md": "shop\n\nHow to run it.\n" });
  }
  const go = LANGS.go;
  out.push({ id: "file moved inside its package/go", type: "file moved inside its package", lang: "go", conflict: false, symbol: "Total",
    base: { ...go.extra, [go.lib]: go.base }, a: { [go.lib]: null, "price/total.go": go.base }, b: { [go.caller]: go.call } });
  const plain = (type, lang, conflict, symbol, base, a, b) => out.push({ id: `${type}/${lang}`, type, lang, conflict, symbol, base, a, b });

  const schema = { "migrations/0001.sql": "CREATE TABLE users (id INT, email TEXT, name TEXT);\n", "store.go": "package store\n", "store.py": "\n", "store.js": "\n" };
  const renameEmail = { "migrations/0002.sql": "ALTER TABLE users RENAME COLUMN email TO email_address;\n" };
  const queries = (sql) => ({
    go: { "store.go": `package store\n\nconst q = \`${sql}\`\n` }, py: { "store.py": `Q = "${sql}"\n` }, js: { "store.js": `export const q = "${sql}";\n` } });
  for (const [lang, b] of Object.entries(queries("SELECT id, email FROM users WHERE id = 1"))) plain("column rename + query", lang, true, "column:users.email", schema, renameEmail, b);
  for (const [lang, b] of Object.entries(queries("SELECT id, name FROM users WHERE id = 1"))) plain("query on another column", lang, false, "column:users.email", schema, renameEmail, b);
  for (const [lang, b] of Object.entries(queries("SELECT id, email FROM contacts WHERE id = 1"))) plain("same column in another table", lang, false, "column:users.email", schema, renameEmail, b);

  const routes = {
    js: ["api.js", "app.get('/orders/recent', recent);\napp.get('/orders/all', all);\n", "app.get('/orders/recent', recent);\n"],
    go: ["api.go", "package api\n\nfunc routes() {\n\tprotected(\"GET /orders/recent\", recent)\n\tprotected(\"GET /orders/all\", all)\n}\n", "\tprotected(\"GET /orders/recent\", recent)\n"],
  };
  for (const [lang, [file, base, line]] of Object.entries(routes)) {
    const removed = { [file]: swap(base, [line, ""]) };
    const client = (route) => ({ "client.js": `export const load = (api) => fetch(api + "${route}");\n` });
    plain("route removed + client", lang, true, "route:/orders/recent", { [file]: base, "client.js": "\n" }, removed, client("/orders/recent"));
    plain("client of another route", lang, false, "route:/orders/recent", { [file]: base, "client.js": "\n" }, removed, client("/orders/all"));
    plain("route moved in its file", lang, false, "route:/orders/recent", { [file]: base, "client.js": "\n" },
      { [file]: swap(swap(base, [line, ""]), [lang === "js" ? "all);\n" : "all)\n", (lang === "js" ? "all);\n" : "all)\n") + line]) }, client("/orders/recent"));
  }

  const env = { js: ["config.js", (n) => `export const limit = process.env.${n};\n`], py: ["config.py", (n) => `import os\n\nLIMIT = os.environ["${n}"]\n`],
    go: ["config.go", (n) => `package config\n\nimport "os"\n\nvar Limit = os.Getenv("${n}")\n`] };
  for (const [lang, [file, read]] of Object.entries(env)) {
    const base = { [file]: read("SHOP_LIMIT"), [`worker.${lang}`]: "\n" };
    plain("env var renamed + read", lang, true, "env:SHOP_LIMIT", base, { [file]: read("SHOP_MAX") }, { [`worker.${lang}`]: read("SHOP_LIMIT") });
    plain("read of another env var", lang, false, "env:SHOP_LIMIT", base, { [file]: read("SHOP_MAX") }, { [`worker.${lang}`]: read("SHOP_REGION") });
  }
  return out;
}

/** Every case as branches of one repository, written in one Git process. */
function buildRepo(dir, list) {
  const parts = [];
  let mark = 0;
  const commit = (ref, files, from) => {
    parts.push(`commit refs/heads/${ref}\nmark :${++mark}\ncommitter Bench <bench@example.com> 1700000000 +0000\ndata 4\ncase\n${from ? `from :${from}\n` : ""}`);
    for (const [file, text] of Object.entries(files)) {
      parts.push(text === null ? `D ${file}\n` : `M 100644 inline ${file}\ndata ${Buffer.byteLength(text)}\n${text}\n`);
    }
    parts.push("\n");
    return mark;
  };
  list.forEach((c, i) => {
    const base = commit(`c${i}/base`, c.base);
    commit(`c${i}/a`, c.a, base);
    commit(`c${i}/b`, c.b, base);
  });
  execFileSync("git", ["init", "-q", dir]);
  execFileSync("git", ["fast-import", "--quiet"], { cwd: dir, input: parts.join("") });
}

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : "n/a");

async function main() {
  const args = process.argv.slice(2);
  const outFile = args.includes("--out") ? path.resolve(args[args.indexOf("--out") + 1]) : "";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "memro-semantic-"));
  process.env.MEMRO_HOME = tmp; // the scanner's cache must not touch the user's
  try {
    const { changedSymbols, usedSymbols } = await import("../../cli/src/symbols.js");
    const { projectSymbols } = await import("../../cli/src/symbol-status.js");
    const list = cases(), repo = path.join(tmp, "repo");
    buildRepo(repo, list);
    const agents = [];
    const scan = async (i, side) => {
      let failed = false;
      const options = { base: `c${i}/base`, head: `c${i}/${side}`, budgetMs: 30_000, onFailure: () => { failed = true; } };
      const [changed, used] = await Promise.all([changedSymbols(repo, options), usedSymbols(repo, options)]);
      if (failed) throw new Error(`scan failed: ${list[i].id} ${side}`); // a failed scan must not count as "no warning"
      const c = list[i];
      return { v: 1, state: "working", repo: "shop", branch: `agent-${side}`,
        changed_files: Object.keys(c[side]).map((file) => ({ path: file })), ...projectSymbols(changed, used) };
    };
    for (let i = 0; i < list.length; i += 4) {
      agents.push(...await Promise.all(list.slice(i, i + 4).map(async (c, k) => ({ id: c.id, agents: { "agent:a": await scan(i + k, "a"), "agent:b": await scan(i + k, "b") } }))));
    }
    if (args.includes("--local-matchers")) {
      const { evidence, nodeConflicts } = await import("../../cli/src/symbol-conflicts.js");
      const binary = process.env.MEMRO_CONFLICT_TEST_BINARY;
      if (!binary) throw Error("MEMRO_CONFLICT_TEST_BINARY is required");
      const rows = agents.map(({agents: snapshots}, i) => {
        const active = Object.entries(snapshots).map(([session_id,status]) =>
          ({ session_id, resource: "agents/" + session_id, status: {
            ...status,
            // The edit hook consumes revalidated cache entries. Repeat that
            // projection so a dropped use or type cannot pass this benchmark.
            ...projectSymbols(status.changed_symbols, status.used_symbols.map(r => ({
              name:r.name, kind:r.kind, defined_in:r.file,
            }))),
          } }));
        const cards = evidence(active,"agent:a");
        const node = nodeConflicts(cards);
        // Call the binary directly. Falling back would invalidate the comparison.
        const blood = JSON.parse(execFileSync(binary, [], { input: JSON.stringify(cards), encoding:"utf8", timeout:5000 }));
        const c = list[i];
        const hit = results => results.some(row => row[4] === "high" && (!c.conflict || row[2] === c.symbol));
        return { id:c.id, expected:c.conflict, node:hit(node), blood:hit(blood) };
      });
      for (const engine of ["node","blood"]) {
        const missed = rows.filter(r=>r.expected && !r[engine]);
        const extra = rows.filter(r=>!r.expected && r[engine]);
        const positive = list.filter(c=>c.conflict).length, negative = list.length - positive;
        const caught = positive - missed.length;
        console.log(engine, "false negatives", missed.length, "/", positive, "false positives", extra.length, "/", negative,
          "precision",pct(caught, caught+extra.length), "recall", pct(caught,positive));
        for (const r of [...missed,...extra]) console.log(engine,r.id);
        if (args.includes("--check") && (missed.length || extra.length)) process.exitCode = 1;
      }
      return;
    }
    const input = path.join(tmp, "in.json"), output = path.join(tmp, "out.json");
    fs.writeFileSync(input, JSON.stringify(agents));
    execFileSync("go", ["test", "./internal/store", "-run", "^TestSymbolConflictsBenchBridge$", "-count=1"],
      { cwd: path.join(ROOT, "server"), env: { ...process.env, MEMRO_SEMANTIC_IN: input, MEMRO_SEMANTIC_OUT: output }, stdio: ["ignore", "ignore", "inherit"] });
    const found = JSON.parse(fs.readFileSync(output, "utf8"));

    const results = list.map((c) => {
      const warnings = found[c.id];
      // In a conflict case only a warning about the planted symbol counts as caught.
      const about = c.conflict ? warnings.filter((w) => w.symbol === c.symbol) : warnings;
      return { id: c.id, type: c.type, lang: c.lang, conflict: c.conflict, severity: ["high", "medium", "low"].find((s) => about.some((w) => w.severity === s)) || null,
        warnings: warnings.map((w) => `${w.severity} ${w.symbol}`) };
    });
    const rows = [...new Set(list.map((c) => c.type))].map((type) => {
      const of = results.filter((r) => r.type === type);
      return { type, conflict: of[0].conflict, cases: of.length, high: of.filter((r) => r.severity === "high").length, any: of.filter((r) => r.severity).length };
    });
    const real = results.filter((r) => r.conflict), quiet = results.filter((r) => !r.conflict);
    const high = (rs) => rs.filter((r) => r.severity === "high").length, any = (rs) => rs.filter((r) => r.severity).length;
    const summary = {
      conflicts: real.length, quiet: quiet.length,
      high: { caught: high(real), false_alarms: high(quiet), recall: high(real) / real.length, false_positive_rate: high(quiet) / quiet.length, precision: high(real) / (high(real) + high(quiet) || 1) },
      any: { caught: any(real), false_alarms: any(quiet), recall: any(real) / real.length, false_positive_rate: any(quiet) / quiet.length, precision: any(real) / (any(real) + any(quiet) || 1) },
    };
    console.log("| Planted change | Should warn | Cases | High warnings | Any warning |\n|---|---|---|---|---|");
    for (const r of rows) console.log(`| ${r.type} | ${r.conflict ? "yes" : "no"} | ${r.cases} | ${r.high} | ${r.any} |`);
    for (const level of ["high", "any"]) {
      const s = summary[level];
      console.log(`\n${level === "high" ? "High severity" : "Any severity"}: recall ${s.caught}/${real.length} (${pct(s.caught, real.length)}), false positives ${s.false_alarms}/${quiet.length} (${pct(s.false_alarms, quiet.length)}), precision ${pct(s.caught, s.caught + s.false_alarms)}`);
    }
    const wrong = results.filter((r) => r.conflict !== (r.severity === "high"));
    if (wrong.length) console.log("\nNot as expected:\n" + wrong.map((r) => `- ${r.id}: ${r.conflict ? "expected a high warning" : "expected none"}, got ${r.warnings.join(", ") || "none"}`).join("\n"));
    if (outFile) {
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, JSON.stringify({ summary, types: rows, results }, null, 2) + "\n");
    }
    if (args.includes("--check") && (summary.high.recall < 0.9 || summary.high.false_positive_rate > 0.05)) {
      console.error("\nBelow target: high-severity recall must be at least 90% with at most 5% false positives (#292).");
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

await main();
