// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "../src/child.js";
import { isolateGit } from "../test-support/git-env.js";
import { installHookFiles } from "../src/clients.js";
import { changedSymbols, usedSymbols } from "../src/symbols.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro used symbols "));
  const previous = process.env;
  process.env = { ...previous, MEMRO_HOME: root, MEMRO_HOOKS_DIR: path.join(root, ".memro", "hooks") };
  t.after(() => { process.env = previous; fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  isolateGit(root);
  const cwd = path.join(root, "my repo");
  fs.mkdirSync(cwd);
  const git = (...args) => execFileSync("git", args, { cwd, env: { ...process.env }, encoding: "utf8", timeout: 5000 }).trim();
  const write = (file, source) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), source + "\n");
  };
  const commit = message => { git("add", "-A"); git("commit", "-qm", message); return git("rev-parse", "HEAD"); };
  git("init", "-q", "-b", "main");
  return { root, cwd, write, git, commit };
}

test("new calls use unchanged imports, skip shadowed bindings and read only committed changed lines", async t => {
  const { root, cwd, git, write, commit } = fixture(t);
  write("auth/login.ts", "export function login(user: string) { return user; }");
  const prefix = 'import { login } from "../auth/login";\noldCall();\n';
  write("api/session.ts", prefix + "export function session(user: string) { return user; }");
  write("api/deleted.ts", "deletedCall();");
  const mergeBase = commit("shared");
  git("checkout", "-qb", "feature");
  write("api/session.ts", prefix + [
    "export function session(user: string) { return login(user); }",
    "function local(login: Function) { return login('shadowed'); }",
    "function other() { const login = () => 1; return login(); }",
    "// login(user) in a comment",
    "const literal = 'login(user) in a string';",
    "function destructure(source: any) { const { login } = source; return login(); }",
  ].join("\n"));
  write("api/only import.ts", 'import { login as signIn } from "../auth/login.js";');
  write("api/local.ts", "const login = 3;\nconst next = login + 1;");
  fs.unlinkSync(path.join(cwd, "api/deleted.ts"));
  const head = commit("consumer");
  git("checkout", "-q", "main");
  write("api/upstream.js", "unrelated();");
  commit("upstream");
  write("api/session.ts", "dirtyCall();");
  git("add", "api/session.ts");
  write("api/session.ts", "workingTreeCall();");
  fs.unlinkSync(path.join(cwd, "auth/login.ts"));
  const start = performance.now();
  const rows = await usedSymbols(cwd, { base: "main", head: "feature", budgetMs: 5000 });
  t.diagnostic("cold branch references " + Math.round(performance.now() - start) + " ms");
  assert.deepEqual(rows, [
    { file: "api/only import.ts", name: "login", kind: "import", line: 1, defined_in: "auth/login.ts" },
    { file: "api/session.ts", name: "login", kind: "call", line: 3, defined_in: "auth/login.ts" },
  ]);
  const pinned = { mergeBase, head, budgetMs: 5000 };
  assert.notDeepEqual(await changedSymbols(cwd, pinned), rows);
  const cache = path.join(root, ".memro", "symbols", "used-v2", "used-" + mergeBase + "-" + head + ".json");
  assert.deepEqual(JSON.parse(fs.readFileSync(cache, "utf8")), rows);
  const warm = performance.now();
  assert.deepEqual(await usedSymbols(path.join(root, "missing"), pinned), rows);
  t.diagnostic("warm pinned lookup " + (performance.now() - warm).toFixed(1) + " ms");
  assert.ok(performance.now() - warm < 250);
  assert.deepEqual(await usedSymbols(cwd, { ...pinned, deadline: Date.now() - 1 }), []);
  assert.deepEqual(await usedSymbols(cwd, { ...pinned, mergeBase: head }), []);
});

test("installed JS and TS parsers resolve relative aliases, namespaces, CommonJS and types, with name-only fallback", async t => {
  const { root, cwd, write, commit } = fixture(t);
  write("auth/index.js", "export function login() {}");
  write("model.ts", "export interface User { id: string }");
  const mergeBase = commit("definitions");
  write("api/client.js", [
    'import * as auth from "../auth";',
    'const { login: signIn } = require("../auth");',
    `const quote = /^['"]/;`,
    "auth.login();",
    "signIn();",
    "unknownCall();",
    "const ratio = 1 / divisor();",
  ].join("\n"));
  write("client.ts", [
    'import type { User as Account } from "./model";',
    'import { send } from "external";',
    "function run(user: Account) { send(user.id); }",
  ].join("\n"));
  const head = commit("uses");
  const hooks = path.join(root, ".memro", "hooks");
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}');
  installHookFiles(hooks);
  const installed = await import(pathToFileURL(path.join(hooks, "symbols.js")).href);
  const rows = await installed.usedSymbols(cwd, { mergeBase, head, budgetMs: 5000 });
  assert.deepEqual(rows.filter(r => r.kind === "call").map(r => [r.name, r.defined_in]), [
    ["login", "auth/index.js"], ["login", "auth/index.js"], ["unknownCall", undefined], ["divisor", undefined], ["send", undefined],
  ]);
  assert.equal(rows.find(r => r.kind === "type" && r.name === "User")?.defined_in, "model.ts");
  assert.equal(rows.find(r => r.kind === "field" && r.name === "id")?.defined_in, "model.ts");
});

test("Go uses the nearest committed module and the defining package file for calls and fields", async t => {
  const { cwd, write, commit } = fixture(t);
  write("go.mod", "module unrelated.example/root");
  write("server/go.mod", "module example.test/server");
  write("server/auth/login.go", "package auth\nfunc Login(u User) {}");
  write("server/auth/model.go", "package auth\ntype User struct { ID string }");
  write("server/auth/methods.go", "package auth\nfunc (u *User) Refresh() {}");
  write("server/api/helper.go", "package api\nfunc helper() {}");
  const mergeBase = commit("Go definitions");
  write("server/go.mod", "module example.test/server\n\ngo 1.22");
  write("server/api/session.go", [
    "package api",
    "import (",
    '  a "example.test/server/auth"',
    '  "fmt"',
    ")",
    "func Session(u a.User) {",
    "  a.Login(a.User{ID: u.ID})",
    "  fmt.Println(u.ID)",
    "  helper()",
    "  u.Refresh()",
    "  login := 1",
    "  _ = login",
    "}",
  ].join("\n"));
  const head = commit("Go consumer");
  write("server/go.mod", "module changed.invalid");
  const rows = await usedSymbols(cwd, { mergeBase, head, budgetMs: 5000 });
  assert.equal(rows.find(r => r.name === "Login")?.defined_in, "server/auth/login.go");
  assert.equal(rows.find(r => r.name === "helper")?.defined_in, "server/api/helper.go");
  assert.equal(rows.find(r => r.name === "Refresh")?.defined_in, "server/auth/methods.go");
  assert.ok(rows.some(r => r.name === "User" && r.kind === "type" && r.defined_in === "server/auth/model.go"));
  assert.deepEqual(rows.filter(r => r.name === "ID").map(r => [r.kind, r.defined_in]), [
    ["field", "server/auth/model.go"], ["field", "server/auth/model.go"],
  ]);
  assert.ok(rows.some(r => r.name === "Println" && !r.defined_in));
  assert.ok(!rows.some(r => ["login", "Session"].includes(r.name)));
});

test("Python resolves relative and repository absolute imports, including aliases and scoped locals", async t => {
  const { cwd, write, commit } = fixture(t);
  write("pkg/auth.py", "def login(user): pass");
  write("pkg/models.py", "class User: pass");
  const mergeBase = commit("Python definitions");
  write("pkg/api/session.py", [
    "from ..auth import login as sign_in",
    "from pkg.models import User",
    "import pkg.auth as auth",
    "def session(user: User):",
    "    return sign_in(user)",
    "def other(sign_in):",
    "    return sign_in(1)",
    "def local():",
    "    sign_in = 3",
    "    return sign_in",
    "auth.login(None)",
    "import pkg.auth",
    "pkg.auth.login(None)",
  ].join("\n"));
  const head = commit("Python consumer");
  const rows = await usedSymbols(cwd, { mergeBase, head, budgetMs: 5000 });
  assert.deepEqual(rows.filter(r => r.kind === "call").map(r => [r.name, r.line, r.defined_in]), [
    ["login", 5, "pkg/auth.py"], ["login", 11, "pkg/auth.py"], ["login", 13, "pkg/auth.py"],
  ]);
  assert.ok(rows.some(r => r.name === "User" && r.kind === "type" && r.defined_in === "pkg/models.py"));
  assert.ok(rows.some(r => r.kind === "import" && r.name === "login" && r.defined_in === "pkg/auth.py"));
});

test("named re-exports resolve a changed caller against the committed module only", async t => {
  const { cwd, write, commit } = fixture(t);
  write("auth/login.ts", "export function login(user: string) { return user; }");
  write("auth/index.ts", 'export {\n login as signIn,\n} from "./login.js";');
  write("session.ts", 'import { signIn as check } from "./auth";');
  const mergeBase = commit("shared API");
  write("session.ts", 'import { signIn as check } from "./auth";\nconst session = check("alice");');
  const head = commit("call through index");
  write("auth/index.ts", 'export { logout as signIn } from "./logout";');
  assert.deepEqual(await usedSymbols(cwd, { mergeBase, head, budgetMs: 5000 }), [
    { file: "session.ts", line: 2, name: "login", kind: "call", defined_in: "auth/login.ts" },
  ]);
});

test("same-line named and default uses retain both destinations in either order", async t => {
  const { cwd, write, commit } = fixture(t);
  write("rates.js", "export function price(n) { return n; }");
  write("index.js", "export default function quote(n) { return n; }\nexport {price as quote} from './rates.js';");
  const bindings = "import quote, {quote as namedQuote} from './index.js';\n";
  write("caller.js", bindings);
  const mergeBase = commit("import both");
  for (const line of ["namedQuote(1); quote(2);", "quote(2); namedQuote(1);"]) {
    await t.test(line, async () => {
      write("caller.js", bindings + line);
      const head = commit(line);
      const rows = await usedSymbols(cwd, { mergeBase, head, budgetMs: 5000 });
      assert.deepEqual(rows.map(r => [r.name, r.defined_in]).sort(), [
        ["price", "rates.js"], ["quote", "index.js"],
      ], line);
    });
  }
});
