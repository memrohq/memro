// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Contracts beyond code symbols (#291): database columns and tables, HTTP
// routes and environment variables. A branch's diff (unified=0 patches) gives
// the contracts it changes and the ones its added lines use; they are published
// beside code symbols under namespaced names (column:users.email,
// route:GET /x, env:API_KEY) so the server matches them by name.
// shortcut: line patterns, not parsers; covers SQL migrations, Go and JS route
// tables and env reads as this repo writes them; widen when a miss is reported.

const lines = (patch, sign) => String(patch).split("\n")
  .filter((l) => l.startsWith(sign) && !l.startsWith(sign.repeat(3)))
  .map((l) => l.slice(1));

const SQL_FILE = /\.sql$/i;
const RENAME_COLUMN = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?["`]?([\w.]+)["`]?\s+RENAME\s+(?:COLUMN\s+)?["`]?(\w+)["`]?\s+TO\s+["`]?(\w+)/i;
const DROP_COLUMN = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?["`]?([\w.]+)["`]?\s+DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?["`]?(\w+)/i;
const RENAME_TABLE = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?([\w.]+)["`]?\s+RENAME\s+TO\s+["`]?(\w+)/i;
const DROP_TABLE = /DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?([\w.]+)/i;
// Route registrations: Go ServeMux patterns ("GET /x" in HandleFunc, Handle,
// protected(...), public(...)) and Express/router calls (app.get("/x", ...)).
const GO_ROUTE = /\b(?:HandleFunc|Handle|protected|public|route)\(\s*"((?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/[^"\s]*)"/g;
const JS_ROUTE = /\b(?:app|router|server)\.(get|post|put|patch|delete)\(\s*["'`](\/[^"'`\s]*)["'`]/g;
// Client calls: fetch("/x"), a call(cfg, "/x"), axios.get("/x"), e.do(..., "GET", "/x").
const CLIENT_CALL = /["'`]((?:GET|POST|PUT|PATCH|DELETE)\s+)?(\/[a-z0-9_-]+(?:\/[^"'`\s?]*)?)["'`]/gi;
const ENV_READ = /\b(?:os\.Getenv|os\.LookupEnv|env(?:Int|Bool|Duration|String)?)\(\s*"([A-Z][A-Z0-9_]+)"|process\.env\.([A-Z][A-Z0-9_]+)|process\.env\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\]|os\.environ(?:\.get)?[[(]\s*["']([A-Z][A-Z0-9_]+)["']/g;

// Routes are named by path only: client calls rarely say their method, and the
// server matches names exactly. The method goes in the change description.
const routeName = (path) => "route:" + (path.replace(/\/+$/, "") || "/");
const splitRoute = (pattern) => { const [method, path] = pattern.trim().split(/\s+/); return { method: method.toUpperCase(), path }; };
const envNames = (text) => [...text.matchAll(ENV_READ)].map((m) => m[1] || m[2] || m[3] || m[4]);

/** Contracts a branch's diff changes: renamed or dropped columns and tables,
 * removed routes, and env vars no longer read under their old name. */
export function contractChanges(files) {
  const out = [];
  const add = (file, kind, name, changes, extra = {}) => out.push({ file, kind, name, contract_changed: true, changes, ...extra });
  for (const { file, patch = "" } of files) {
    const added = lines(patch, "+"), removed = lines(patch, "-");
    if (SQL_FILE.test(file)) {
      for (const l of added) {
        let m;
        if ((m = l.match(RENAME_COLUMN)) && !RENAME_TABLE.test(l)) add(file, "column", `column:${m[1]}.${m[2]}`, [`renamed to ${m[3]}`]);
        else if ((m = l.match(RENAME_TABLE))) add(file, "table", `table:${m[1]}`, [`renamed to ${m[2]}`]);
        else if ((m = l.match(DROP_COLUMN))) add(file, "column", `column:${m[1]}.${m[2]}`, ["removed"]);
        else if ((m = l.match(DROP_TABLE))) add(file, "table", `table:${m[1]}`, ["removed"]);
      }
      continue;
    }
    // A route registered on a removed line and not on any added line is gone.
    const routes = (text) => new Map([...text.matchAll(GO_ROUTE)].map((m) => splitRoute(m[1]))
      .concat([...text.matchAll(JS_ROUTE)].map((m) => ({ method: m[1].toUpperCase(), path: m[2] })))
      .map((r) => [`${r.method} ${routeName(r.path)}`, r]));
    const before = routes(removed.join("\n")), after = routes(added.join("\n"));
    for (const [key, r] of before) if (!after.has(key)) add(file, "route", routeName(r.path), [`${r.method} removed`]);
    // An env var read on a removed line and not on any added line: renamed when
    // the hunk reads exactly one new name instead, otherwise removed.
    const oldEnv = new Set(envNames(removed.join("\n"))), newEnv = new Set(envNames(added.join("\n")));
    const gone = [...oldEnv].filter((n) => !newEnv.has(n)), fresh = [...newEnv].filter((n) => !oldEnv.has(n));
    for (const n of gone) add(file, "env", `env:${n}`, [gone.length === 1 && fresh.length === 1 ? `renamed to ${fresh[0]}` : "removed"]);
  }
  return out;
}

/** Contracts a branch's added lines use: columns named in queries, routes its
 * clients call, env vars it reads. `known` limits columns to tables the other
 * side may change: columns are recorded as table.column from query text. */
export function contractUses(files) {
  const out = [], seen = new Set();
  const use = (file, kind, name) => {
    if (seen.has(name)) return;
    seen.add(name);
    out.push({ file, kind, name });
  };
  for (const { file, patch = "" } of files) {
    const text = lines(patch, "+").join("\n");
    if (SQL_FILE.test(file)) continue; // migrations change contracts; their uses are schema, not callers
    for (const n of envNames(text)) use(file, "env", `env:${n}`);
    // Columns: SQL in code names tables and columns; record table.column pairs
    // from qualified references (users.email) and FROM/UPDATE/INTO t ... col.
    for (const m of text.matchAll(/\b(?:FROM|UPDATE|INTO|JOIN)\s+["`]?([a-z_][\w.]*)["`]?([^;"`]{0,400})/gi)) {
      const table = m[1];
      use(file, "table", `table:${table}`);
      for (const c of m[2].matchAll(/\b([a-z_][a-z0-9_]*)\b/g)) {
        if (!/^(where|and|or|set|values|select|from|as|on|in|is|not|null|by|order|group|limit|returning|join|left|right|inner|outer|true|false|default|now|count|distinct|into|update|delete|insert)$/i.test(c[1])) {
          use(file, "column", `column:${table}.${c[1]}`);
        }
      }
    }
    for (const m of text.matchAll(/\bSELECT\s+([^;]{0,400}?)\s+FROM\s+["`]?([a-z_][\w.]*)/gi)) {
      for (const c of m[1].matchAll(/\b([a-z_][a-z0-9_]*)\b/g)) use(file, "column", `column:${m[2]}.${c[1]}`);
    }
    for (const m of text.matchAll(CLIENT_CALL)) use(file, "route", routeName(m[2]));
  }
  return out;
}
