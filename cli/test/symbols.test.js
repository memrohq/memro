// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { installHookFiles } from "../src/clients.js";
import { execFileSync } from "../src/child.js";
import { isolateGit } from "../test-support/git-env.js";
import { changedSymbols, symbolsInFile } from "../src/symbols.js";

const fixtures = {
  "math.js": [
    "/** @returns {number} */\nexport function Total(x) { return x; }",
    ["x)", "x, y)"], ["{number}", "{string}"], ["export ", ""], ["Total", "Sum"], ["return x", "return x + 1"],
  ],
  "math.ts": [
    "export function Total(\n  x: number,\n): number { return x; }",
    ["x: number,", "x: number, y: number,"], ["): number", "): string"], ["export ", ""],
    ["Total", "Sum"], ["return x", "return x + 1"],
  ],
  "math.go": [
    "package math\nfunc Total(x int) int { return x }",
    ["x int", "x, y int"], [") int", ") string"], ["Total", "total"], ["Total", "Sum"], ["return x", "return x + 1"],
  ],
  "math.py": [
    "def Total(\n    x: int,\n) -> int:\n    return x\n",
    ["x: int,", "x: int, y: int,"], ["-> int", "-> str"], ["Total", "_Total"], ["Total", "Sum"], ["return x", "return x + 1"],
  ],
};
const reasons = ["parameters", "return_type", "unexported", "renamed", "body"];
for (const [file, [before, ...pairs]] of Object.entries(fixtures)) {
  for (const [index, pair] of pairs.entries()) {
    const reason = reasons[index];
    test(file + " detects " + reason, () => {
      const rows = symbolsInFile({ file, before, after: before.replace(...pair) });
      assert.equal(rows.length, 1);
      const [row] = rows;
      assert.equal(row.kind, "function");
      assert.equal(row.file, file);
      assert.equal(row.contract_changed, reason !== "body");
      assert.ok(row.changes.includes(reason));
      if (reason === "renamed") {
        assert.equal(row.previous_name, "Total");
        assert.equal(row.name, "Sum");
      }
    });
  }
  test(file + " distinguishes removal from a new definition", () => {
    const [removed] = symbolsInFile({ file, before });
    assert.deepEqual(removed.changes, ["removed"]);
    assert.equal(removed.contract_changed, true);
    assert.deepEqual(symbolsInFile({ file, after: before })[0].changes, ["added"]);
  });
}

test("JS/TS ignores comments, strings and unchanged declarations and qualifies class methods", () => {
  const before = [
    "// export function Ghost() {}",
    "const message = 'export class Fake {}';",
    "export class Client {",
    "  run(x = wrap(1, 2)): string { if (x) { return '}'; } return ''; }",
    "}",
    "export class Other { run() {} }",
    "export interface Config { enabled: boolean }",
    "export type Id = string;",
    "export const Limit: number = 10;",
    "export const inc = (n: number): number => n + 1;",
    "const internal = 3;",
  ].join("\n");
  const after = before.replace("wrap(1, 2)", "wrap(1, 2), extra = 1").replace("boolean", "string")
    .replace("Id = string", "Id = number").replace("10;", "20;").replace("n + 1", "n + 2")
    .replace("internal = 3", "internal = 4");
  const rows = symbolsInFile({ file: "client.ts", before, after });
  assert.deepEqual(rows.map(r => [r.name, r.kind, r.owner, r.contract_changed]), [
    ["run", "method", "Client", true], ["Config", "interface", undefined, true],
    ["Id", "type", undefined, true], ["Limit", "constant", undefined, false],
    ["inc", "function", undefined, false],
  ]);
  assert.deepEqual(symbolsInFile({ file: "client.ts", before, after: before.replace("Ghost", "OtherGhost") }), []);
});

test("named JS exports, function expressions and ambiguous renames", () => {
  const before = "const a = function(x) { return x; };\nexport { a };";
  const [row] = symbolsInFile({ file: "src/index.mjs", before, after: before.split("\n")[0] });
  assert.equal(row.kind, "function");
  assert.deepEqual(row.changes, ["unexported"]);
  const ambiguous = symbolsInFile({ file: "x.js", before: "function a() {} function b() {}", after: "function c() {}" });
  assert.deepEqual(ambiguous.map(r => r.changes[0]), ["added", "removed", "removed"]);
});

test("Go receiver types, grouped constants, interfaces and structs", () => {
  const after = "package api\nconst (\n Limit = 1\n hidden = 2\n)\ntype Client struct { n int }\n" +
    "type Reader interface { Read() int }\nfunc (c *Client) Read() (int, error) { return 1, nil }";
  const rows = symbolsInFile({ file: "client.go", after });
  assert.deepEqual(rows.map(r => [r.name, r.kind, r.owner]), [
    ["Limit", "constant", undefined], ["Client", "type", undefined],
    ["Reader", "interface", undefined], ["Read", "method", "Client"],
  ]);
});

test("Python understands __all__, multiline methods, type aliases and docstrings", () => {
  const before = '__all__ = ["Client", "LIMIT"]\nLIMIT = 2\nclass Client:\n' +
    '    """def fake(): pass"""\n    async def run(self, values: list[int]) -> int:\n        return 1\n' +
    "type Alias = int\n";
  const after = before.replace(', "LIMIT"', "").replace("list[int]", "list[str]").replace("Alias = int", "Alias = str");
  const rows = symbolsInFile({ file: "client.py", before, after });
  assert.deepEqual(rows.map(r => [r.name, r.changes]), [
    ["LIMIT", ["unexported"]], ["run", ["parameters"]], ["Alias", ["type"]],
  ]);
  assert.equal(rows[1].owner, "Client");
});

test("pluggable parsers and hunk fallback emit no bodies or guessed contract changes", () => {
  const parsers = [{ matches: () => true, parse: body => [{ name: "Demo", kind: "type", body }] }];
  const [row] = symbolsInFile({ file: "x.custom", before: "one", after: "two", parsers });
  assert.deepEqual(row.changes, ["body"]);
  const patch = "@@ -2 +2 @@ pub fn refresh<T>() {\n-old\n+new\n@@ -9 +9 @@ pub fn refresh<T>() {";
  assert.deepEqual(symbolsInFile({ file: "lib.rs", patch }),
    [{ name: "refresh", kind: "function", file: "lib.rs", contract_changed: null, changes: ["hunk"] }]);
  assert.deepEqual(symbolsInFile({ file: "image.js", after: "function a() {}\0" }), []);
});

test("class fields and overloads retain the owning symbol without reporting clean signatures", () => {
  for (const [file, before] of [["model.ts", "export class Item { id: string; }"], ["model.py", "class Item:\n    id: string\n"]]) {
    const [item] = symbolsInFile({ file, before, after: before.replace("string", "number") });
    assert.equal(item.name, "Item");
    assert.equal(item.kind, "class");
    assert.deepEqual(item.changes, ["type"]);
  }
  const before = "function f(x: string): string;\nfunction f(x: number): number;\nfunction f(x: any) { return x; }";
  assert.deepEqual(symbolsInFile({ file: "x.ts", before, after: before + "\n// note" }), []);
  const rows = symbolsInFile({ file: "x.ts", before, after: before.replace("x: string", "x: boolean") });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].changes, ["parameters"]);
});

test("the installed module parses a batch outside the repo without package dependencies", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro isolated parser "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  const hooks = path.join(root, ".memro", "hooks");
  installHookFiles(hooks);
  const installed = await import(pathToFileURL(path.join(hooks, "symbols.js")).href);
  const before = Array.from({ length: 300 }, (_, i) => "export function f" + i + "(x: number) { return x; }").join("\n");
  const after = before.replaceAll("x: number", "x: number, y: number");
  const start = performance.now();
  const rows = installed.symbolsInFile({ file: "many.ts", before, after });
  const duration = performance.now() - start;
  assert.equal(rows.length, 300);
  assert.ok(duration < 1000);
  t.diagnostic("300 declaration pairs " + duration.toFixed(1) + " ms");
});

test("real merge-base diff excludes upstream and working edits, caches by both commits and respects the deadline", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro symbol fixtures "));
  const previous = process.env;
  process.env = { ...previous, MEMRO_HOME: root, MEMRO_HOOKS_DIR: path.join(root, ".memro", "hooks") };
  t.after(() => { process.env = previous; fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  isolateGit(root);
  const cwd = path.join(root, "shared repo");
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync("git", args, { cwd, env: { ...process.env }, encoding: "utf8", timeout: 5000 }).trim();
  const write = (file, source) => fs.writeFileSync(path.join(cwd, file), source);
  const commit = message => { git("add", "-A"); git("commit", "-qm", message); return git("rev-parse", "HEAD"); };
  git("init", "-q", "-b", "main");
  for (const [file, [source]] of Object.entries(fixtures)) write(file, source + "\n");
  write("old name.js", "export function moved() { return 1; }\n");
  write("gone.py", "def gone(): pass\n");
  write("example.c", "int fallback(void) {\n  return 1;\n}\n");
  const mergeBase = commit("shared");
  git("checkout", "-qb", "feature");
  for (const [file, [source, params]] of Object.entries(fixtures)) write(file, source.replace(...params) + "\n");
  fs.renameSync(path.join(cwd, "old name.js"), path.join(cwd, "new name.js"));
  fs.unlinkSync(path.join(cwd, "gone.py"));
  write("example.c", "int fallback(void) {\n  return 2;\n}\n");
  write("new file.js", "export const Name = 'fixture body only';\n");
  const intermediate = commit("feature");
  write("new file.js", "export const Name = 'fixture body only updated';\n");
  const head = commit("follow-up");
  git("checkout", "-q", "main");
  write("upstream.js", "export function upstream() {}\n");
  commit("upstream");
  write("math.js", "export function dirty() {}\n");
  const start = performance.now();
  const rows = await changedSymbols(cwd, { base: "main", head: "feature", budgetMs: 5000 });
  t.diagnostic("cold full branch scan " + Math.round(performance.now() - start) + " ms");
  assert.equal(rows.length, 8);
  for (const file of Object.keys(fixtures)) assert.ok(rows.some(r => r.file === file && r.changes.includes("parameters")), file);
  assert.equal(rows.find(r => r.name === "moved").previous_file, "old name.js");
  assert.deepEqual(rows.find(r => r.name === "gone").changes, ["removed"]);
  assert.equal(rows.find(r => r.name === "fallback").contract_changed, null);
  assert.equal(rows.find(r => r.name === "Name").file, "new file.js");
  const cache = path.join(root, ".memro", "symbols", "v8", mergeBase + "-" + head + ".json");
  assert.doesNotMatch(fs.readFileSync(cache, "utf8"), /fixture body only|return|upstream|dirty/);
  const warm = performance.now();
  const missing = path.join(root, "not a checkout");
  assert.deepEqual(await changedSymbols(missing, { mergeBase, head }), rows);
  const elapsed = performance.now() - warm;
  t.diagnostic("pinned cache hit " + elapsed.toFixed(1) + " ms");
  assert.ok(elapsed < 250);
  const delta = await changedSymbols(cwd, { mergeBase: intermediate, head, budgetMs: 5000 });
  assert.deepEqual(delta.map(r => r.name), ["Name"]);
  assert.deepEqual(await changedSymbols(cwd, { mergeBase: head, head }), []);
  fs.writeFileSync(cache, "{");
  assert.deepEqual(await changedSymbols(cwd, { mergeBase, head, budgetMs: 5000 }), rows);
  const expired = performance.now();
  assert.deepEqual(await changedSymbols(cwd, { base: "main", head: "feature", budgetMs: 1 }), []);
  assert.ok(performance.now() - expired < 500);
  assert.deepEqual(await changedSymbols(missing, { deadline: Date.now() - 1 }), []);
  assert.deepEqual(await changedSymbols(missing, { deadline: Date.now() - 1 }), []);
  const logs = fs.readFileSync(path.join(process.env.MEMRO_HOOKS_DIR, "log.jsonl"), "utf8");
  assert.equal(logs.split("budget exhausted").length - 1, 1);
  assert.ok(!logs.includes(root));
});

test("Go pointer receivers and JavaScript generators change the caller contract", () => {
  for (const [file, signature] of [
    ["store.go", "package db\nfunc (s @Store[T]) Get(key string) string { return key }"],
    ["store.go", "package db\nfunc (@Store) Get(key string) string { return key }"],
    ["items.js", "export function@ items() {}"],
    ["items.js", "export class Bucket { async @items() {} }"],
    ["items.js", "export const items = function@ () {};"],
    ["items.js", "export const items = function@ iterate() {};"],
  ]) {
    const before = signature.replace("@", ""), after = signature.replace("@", "*");
    const declaration = source => symbolsInFile({ file, after: source }).find(r => r.name === "Get" || r.name === "items");
    const plain = declaration(before);
    const [changed] = symbolsInFile({ file, before, after });
    assert.deepEqual(changed?.changes, ["modifiers"], signature);
    assert.equal(changed.contract_changed, true);
    assert.ok(changed.contract_id && plain.contract_id);
    assert.notEqual(changed.contract_id, plain.contract_id, signature);
    assert.equal(changed.contract_id, declaration(after).contract_id, signature);
  }
});

test("renaming a receiver is quiet and a generator rename keeps its old caller name", () => {
  const before = "package db\nfunc (s *Store[T]) Get() {}";
  assert.deepEqual(symbolsInFile({ file: "db.go", before, after: before.replace("s *", "db *") }), []);
  const [renamed] = symbolsInFile({ file: "items.js", before: "export function* items() {}", after: "export function* entries() {}" });
  assert.equal(renamed.previous_name, "items");
  assert.equal(renamed.contract_id, undefined);
});

test("parenthesized Go receivers identify distinct declarations across branch reorderings", () => {
  const file = "lib/lib.go";
  const method = (name, arg) => "func (r (*" + name + ")) Load(x " + arg + ") {}\n";
  const before = method("Reader", "int") + method("Writer", "int");
  const [a] = symbolsInFile({ file, before, after: method("Writer", "int") + method("Reader", "string") });
  const [b] = symbolsInFile({ file, before, after: method("Reader", "int") + method("Writer", "string") });
  assert.equal(a.owner, "Reader");
  assert.equal(b.owner, "Writer");
  assert.notEqual(a.contract_id, b.contract_id);
  const [normal] = symbolsInFile({ file, after: "func (r *Reader) Load(x string) {}" });
  assert.equal(a.contract_id, normal.contract_id);
});

for (const [label, file, plain, variant] of [
  ["Go receiver bindings", "pair.go",
    "func (r Pair[A,B]) Get(x string) A { panic(0) }",
    "func (r Pair[B,A]) Get(x string) A { panic(0) }"],
  ["JavaScript private methods", "api.js",
    "export class API { static *Get(x,y) {} }",
    "export class API { static *#Get(x,y) {} }"],
  ["Python method decorators", "api.py",
    "class API:\n    def Get(self, x, y): pass",
    "class API:\n    @staticmethod\n    def Get(self, x, y): pass"],
  ["stacked Python decorators", "api.py",
    "@wrap(\n    1\n)\n@trace\nasync def Get(x): pass",
    "@wrap(\n    2\n)\n@trace\nasync def Get(x): pass"],
]) {
  test(label + " distinguish otherwise matching declarations", () => {
    const get = (after, before = "") => symbolsInFile({ file, before, after }).find(row => row.name === "Get");
    const a = get(plain), b = get(variant), change = get(variant, plain);
    assert.ok(a?.contract_id && b?.contract_id);
    assert.notEqual(a.contract_id, b.contract_id);
    assert.equal(change.contract_id, b.contract_id);
    assert.ok(change.changes.includes("modifiers"));
    if (file === "api.js") assert.ok(change.changes.includes("unexported"));
    assert.doesNotMatch(JSON.stringify(b), /staticmethod|wrap|trace|\[B,A\]/);
  });
}

for (const [file, source] of [
  ["api.ts", (field, arg, body) => `export class API { value: ${field}; constructor(x: ${arg}) { ${body} } }`],
  ["api.py", (field, arg, body) => `from __future__ import annotations\nclass API:\n    value: ${field}\n    def __init__(self, x: ${arg}): ${body}\n`],
]) {
  test(file + " class IDs include constructor signatures but exclude their bodies", () => {
    const before = source("number", "number", "work()");
    const change = (arg, body = "work()") => symbolsInFile({ file, before, after: source("string", arg, body) })
      .find(row => row.name === "API");
    const caller = change("string"), other = change("boolean");
    assert.ok(caller.contract_id && other.contract_id);
    assert.notEqual(caller.contract_id, other.contract_id);
    assert.equal(change("string", "other()").contract_id, caller.contract_id);
    const changes = after => symbolsInFile({ file, before, after }).some(row => row.name === "API");
    assert.equal(changes(source("number", "boolean", "work()")), true);
    assert.equal(changes(source("number", "number", "other()")), false);
  });
}

test("switching a function expression to an arrow changes the contract for new callers", () => {
  const file = "factory.js";
  const before = "export const make = function(x) {};";
  const regular = "export const make = function(x, y) {};";
  const arrow = "export const make = (x, y) => {};";
  const id = after => symbolsInFile({ file, before, after })[0].contract_id;
  assert.ok(id(regular) && id(arrow));
  assert.notEqual(id(regular), id(arrow));
  const [onlyForm] = symbolsInFile({ file, before: regular, after: arrow });
  assert.deepEqual(onlyForm.changes, ["modifiers"]);
  assert.equal(onlyForm.contract_id, id(arrow));
  assert.equal(id(regular.replace("{}", "{ work(); }")), id(regular));
});

test("TypeScript callable return annotations keep their result and separate body edits", () => {
  const file = "load.ts";
  const signature = (arg, result, value) =>
    `export function load(x: ${arg}): () => ${result} { return () => ${value}; }`;
  const before = signature("number", "number", "1");
  const a = signature("string", "number", "1");
  const b = signature("string", "string", "'one'");
  const row = (before, after) => symbolsInFile({ file, before, after })[0];
  assert.ok(row(before, a).contract_id && row(before, b).contract_id);
  assert.notEqual(row(before, a).contract_id, row(before, b).contract_id);
  assert.deepEqual(row(a, b).changes, ["return_type"]);
  assert.deepEqual(row(a, signature("string", "number", "2")).changes, ["body"]);
});
