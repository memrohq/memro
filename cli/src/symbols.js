// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Committed symbols for semantic conflict prediction. Parsers are local and
// synchronous. Only the projected changes below may leave this module.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "./child.js";
import { debugFailure } from "./conflicts.js";
import { memroHome } from "./home.js";
import { references, usedInTree } from "./symbol-uses.js";
import { contractChanges, contractUses } from "./contracts.js";

const MAX_FILE = 256 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const MAX_FILES = 100;
const identifier = /^[\p{L}_$][\p{L}\p{N}_$]*$/u;
const numeric = /^\d+$/;
const check = deadline => {
  if (Date.now() >= deadline) throw new Error("symbol budget");
};

// Quotes, brackets and comment markers in a JS regex belong to the literal.
// After a value the slash may instead be division.
function regexEnd(source, at, previous) {
  if (previous && !["=", "=>", "(", "[", "{", ",", ":", ";", "return", "?", "!", "|", "&"].includes(previous)) return;
  let inClass = false;
  for (let i = at + 1; i < source.length && source[i] !== "\n"; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === "[") inClass = true;
    else if (source[i] === "]") inClass = false;
    else if (source[i] === "/" && !inClass) {
      while (/[a-z]/i.test(source[i + 1] || "")) i++;
      return i + 1;
    }
  }
}

// Keep strings opaque, drop comments, and pair brackets once. Signatures can
// cross lines and contain calls, annotations and nested defaults.
function tokens(source, python, deadline, js = false) {
  const v = [], line = [], col = [], end = [], stack = [], docs = [];
  const word = /[\p{L}\p{N}_$]+|=>|->|:=|\S/uy;
  let row = 0, start = 0;
  for (let i = 0; i < source.length;) {
    if ((i & 1023) === 0) check(deadline);
    const c = source[i];
    if (c === "\n") { row++; start = ++i; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (python ? c === "#" : source.startsWith("//", i)) {
      const next = source.indexOf("\n", i);
      i = next < 0 ? source.length : next;
      continue;
    }
    const comment = !python && source.startsWith("/*", i);
    const from = i;
    const first = row, column = i - start;
    const regex = js && c === "/" && !comment && regexEnd(source, i, v.at(-1));
    if (regex) i = regex;
    else if (comment || c === '"' || c === "'" || c === "\x60") {
      const close = comment ? "*/" : python && source.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      i += close.length;
      while (i < source.length && !source.startsWith(close, i)) {
        if (source[i] === "\n") { row++; start = i + 1; }
        if (!comment && source[i] === "\\" && source[i + 1] !== "\n") i++;
        i++;
      }
      i += close.length;
      if (comment) {
        if (source.startsWith("/**", from)) {
          const doc = source.slice(from, i);
          docs[v.length] = doc.match(/@returns?\s*\{([^}]+)\}/)?.[1]?.trim();
        }
        continue;
      }
    } else {
      word.lastIndex = i;
      if (!word.exec(source)) { i++; continue; }
      i = word.lastIndex;
    }
    const value = source.slice(from, i), index = v.length;
    if (["(", "[", "{"].includes(value)) stack.push(index);
    if ([")", "]", "}"].includes(value) && stack.length) end[stack.pop()] = index;
    v.push(value);
    line.push(first);
    col.push(column);
  }
  const text = (a, b) => v.slice(a, b).join(" ");
  const next = i => (end[i] ?? i) + 1;
  function statement(i, limit) {
    const first = i;
    while (i < limit && v[i] !== ";") {
      if (i > first && line[i] !== line[i - 1] && !["=", "|", "&", ",", "=>"].includes(v[i - 1])) break;
      i = next(i);
    }
    return i;
  }
  return { v, line, col, end, text, next, statement, docs };
}

const publicGo = name => /^\p{Lu}/u.test(name);
const constant = name => /^[A-Z][A-Z\d_]*$/.test(name);
const modifiers = new Set(["export", "default", "declare", "async", "abstract", "public",
  "protected", "private", "static", "readonly", "override", "get", "set"]);

function braces(source, go, deadline) {
  const { v, end, text, next, statement, docs } = tokens(source, false, deadline, !go);
  const rows = [], exports = new Set();
  function scan(from, limit, owner = "", group = "") {
    const fields = [];
    for (let i = from; i < limit;) {
      check(deadline);
      const start = i;
      if (!go) while (i < limit && modifiers.has(v[i]) && v[i + 1] !== "(") i++;
      // A generator method's star precedes its name, after any modifiers.
      if (!go && owner && v[i] === "*") i++;
      // Keep the public lookup name so making a method private still warns callers.
      if (!go && owner && v[i] === "#") i++;
      const flags = v.slice(start, i);
      const exported = go ? false : owner ? !flags.includes("private") && !flags.includes("#") : flags.includes("export");
      if (exported && !owner && v[i] === "{" && end[i]) {
        for (let j = i + 1; j < end[i]; j++) {
          if (identifier.test(v[j]) && v[j] !== "as" && v[j - 1] !== "as") exports.add(v[j]);
        }
        i = next(i);
        continue;
      }
      const keyword = group || v[i];
      if (go && !group && ["type", "const"].includes(keyword) && v[i + 1] === "(" && end[i + 1]) {
        scan(i + 2, end[i + 1], "", keyword);
        i = next(i + 1);
        continue;
      }
      const method = !!owner && identifier.test(v[i]);
      let j = group || method ? i : i + 1;
      let parent = owner;
      if (go && keyword === "func" && v[j] === "(" && end[j]) {
        const receiver = v.slice(j + 1, end[j]);
        // T and *T have different method sets. The receiver variable
        // itself is local and must not affect the contract.
        if (receiver.includes("*")) flags.push("*");
        // The final identifier before any type arguments names the receiver,
        // including (r (*Reader)) and unnamed (*Reader[T]) receivers.
        const args = receiver.indexOf("[");
        const base = args < 0 ? receiver : receiver.slice(0, args);
        // Pair[A,B] and Pair[B,A] bind a result named A to different slots.
        if (args >= 0) flags.push(text(j + 1 + args, next(j + 1 + args)));
        parent = base.findLast(token => identifier.test(token)) || "?";
        j = next(j);
      }
      if (v[j] === "*") {
        if (!go && keyword === "function") flags.push("*");
        j++;
      }
      const name = v[j++];
      if (!name || !identifier.test(name)) { i = next(i); continue; }
      const visible = go ? publicGo(name) : exported;
      const row = { name, exported: visible, owner: parent, modifiers: flags.filter(x => x !== "export").join(" ") };
      if (method && [":", "=", "?"].includes(v[j])) {
        i = statement(start, limit);
        fields.push(text(start, i));
        continue;
      }
      if (!method && ["class", "interface", "type", "enum"].includes(keyword)) {
        const until = statement(j, limit);
        let body = j;
        while (body < until && v[body] !== "{") body = next(body);
        if (keyword === "class" && body < until && end[body]) {
          const cls = { ...row, kind: "class", shape: text(j, body) };
          rows.push(cls);
          cls.shape += scan(body + 1, end[body], name);
          i = next(body);
        } else {
          const kind = keyword === "interface" || v[j] === "interface" ? "interface" : "type";
          rows.push({ ...row, kind, shape: text(j, until) });
          i = until;
        }
        continue;
      }
      let arrow = false, expression = false;
      if (!method && keyword === "const") {
        const until = statement(j, limit);
        let eq = j;
        while (eq < until && v[eq] !== "=") eq = next(eq);
        const value = eq + 1 + Number(v[eq + 1] === "async");
        let marker = value;
        if (!go) while (marker < until && v[marker] !== "=>") marker = next(marker);
        expression = !go && v[value] === "function";
        if (!expression && (go || marker >= until)) {
          rows.push({ ...row, kind: "constant", shape: text(j, eq), body: text(eq + 1, until) });
          i = until;
          continue;
        }
        arrow = !expression;
        row.shape = text(j, eq);
        // Only regular functions can be constructed with new. Include the
        // form in comparisons as well as the digest, even with identical args.
        row.modifiers += arrow ? " arrow" : " function";
        if (v[eq + 1] === "async") row.modifiers += " async";
        j = value;
        if (expression) {
          j++;
          if (v[j] === "*") { row.modifiers += " *"; j++; }
          if (identifier.test(v[j])) j++; // optional local function name
        }
      }
      if (!arrow && !expression && !method && keyword !== (go ? "func" : "function")) { i = next(i); continue; }
      const generic = j;
      if (go && v[j] === "[") j = next(j);
      if (!go && v[j] === "<") {
        let depth = 1;
        while (++j < limit && depth) {
          if (v[j] === "<") depth++;
          if (v[j] === ">") depth--;
        }
      }
      const single = arrow && v[j + 1] === "=>";
      if (!single && (v[j] !== "(" || !end[j])) { i = next(i); continue; }
      const result = next(j);
      let body = result;
      // In a regular function, => can belong to a callable return type.
      while (body < limit && ![";", "{", "}"].includes(v[body]) && !(arrow && v[body] === "=>")) body = next(body);
      if (!go && v[body] === "{" && v[result] === ":" && ["{", "=>"].includes(v[next(body)])) body = next(body);
      // A call to new API() references the class name API.
      // Include every overload in the class shape, stopping before its body.
      if (method && name === "constructor") fields.push(text(start, result));
      const code = body + Number(arrow);
      const until = v[code] === "{" ? next(code) : arrow ? statement(code, limit) : body;
      rows.push({ ...row, kind: parent ? "method" : "function", parameters: text(generic, result),
        result: text(result, body) || docs[start] || "", body: text(code, until) });
      i = until;
    }
    return JSON.stringify(fields);
  }
  scan(0, v.length);
  if (!go) for (const row of rows) if (!row.owner && exports.has(row.name)) row.exported = true;
  return rows;
}

function python(source, deadline) {
  const { v, line, col, text, next, statement } = tokens(source, true, deadline);
  const rows = [];
  let exports;
  function scan(from, limit, owner = "") {
    const fields = [];
    for (let i = from; i < limit;) {
      check(deadline);
      const start = i, indent = col[i];
      // Collect decorator expressions with the declaration, including multiline
      // calls. Only their contribution to the signature digest leaves the parser.
      while (i < limit && v[i] === "@") i = statement(i, limit);
      if (i >= limit) break;
      if (v[i] === "async") i++;
      const keyword = v[i], name = v[i + 1];
      if (!owner && keyword === "type" && name && identifier.test(name)) {
        const until = statement(i, limit);
        rows.push({ name, owner, kind: "type", exported: !name.startsWith("_"), shape: text(i + 2, until) });
        i = until;
        continue;
      }
      if (!["class", "def"].includes(keyword) || !name || !identifier.test(name)) {
        const until = statement(start, limit);
        if (owner && identifier.test(keyword) && [":", "="].includes(name)) fields.push(text(start, until));
        else if (keyword === "__all__" && v[i + 1] === "=" && ["[", "("].includes(v[i + 2])) {
          exports = new Set(v.slice(i + 3, until).filter(x => /^['"]/.test(x)).map(x => x.slice(1, -1)));
        } else if (!owner && (constant(keyword) || v[i + 2] === "TypeAlias") && [":", "="].includes(name)) {
          let eq = i + 1;
          while (eq < until && v[eq] !== "=") eq = next(eq);
          rows.push({ name: keyword, owner, kind: v[i + 2] === "TypeAlias" ? "type" : "constant",
            exported: true, shape: text(i + 1, v[i + 2] === "TypeAlias" ? until : eq), body: text(eq + 1, until) });
        }
        i = Math.max(start + 1, until + Number(v[until] === ";"));
        continue;
      }
      const args = v[i + 2] === "[" ? next(i + 2) : i + 2;
      const result = v[args] === "(" ? next(args) : args;
      let colon = result;
      while (colon < limit && v[colon] !== ":") colon = next(colon);
      if (colon === limit) break;
      let until = colon + 1;
      while (until < limit && (line[until] === line[colon] || col[until] > indent)) until = next(until);
      const cls = keyword === "class";
      if (owner && !cls && (name === "__init__" || name === "__new__")) fields.push(text(start, colon));
      rows.push({ name, owner, kind: cls ? "class" : owner ? "method" : "function",
        exported: !name.startsWith("_"), parameters: text(i + 2, result), result: text(result, colon),
        modifiers: text(start, i), body: cls ? "" : text(colon + 1, until) });
      if (cls && !owner) {
        const row = rows.at(-1);
        row.shape = scan(colon + 1, until, name);
      }
      i = until;
    }
    return JSON.stringify(fields);
  }
  scan(0, v.length);
  if (exports) for (const row of rows) if (!row.owner) row.exported = exports.has(row.name);
  return rows;
}

// A parser takes one blob and returns declaration records. Its transient
// comparison fields (body, parameters, result, shape, modifiers) stay local.
// This parser is an optional checkout dependency. Never resolve a parser
// from the agent's repository or execute any of the files being inspected.
function syntaxRoles(source, file, deadline) {
  const roles = new Map();
  if (!import.meta.url.endsWith("/cli/src/symbols.js")) return roles;
  const key = node => (node.loc.start.line - 1) + ":" + node.loc.start.column;
  try {
    const { parse } = createRequire(import.meta.url)("../../blood/conflicts/node_modules/@babel/parser");
    const plugins = [];
    if (/\.[cm]?tsx?$/i.test(file)) plugins.push("typescript");
    if (/\.[jt]sx?$/.test(file) && !/\.ts$/.test(file)) plugins.push("jsx");
    const ast = parse(source, {sourceType:"unambiguous", plugins, attachComment:false});
    const todo = [[ast.program,null]];
    while (todo.length) {
      check(deadline);
      const [node,parent] = todo.pop();
      if (/^(?:Optional)?CallExpression$/.test(node.type) || node.type === "NewExpression") {
        const target = node.callee.property ?? node.callee;
        roles.set(key(target), parent?.type === "ExpressionStatement" ? "statement" : "call");
      } else if (node.type === "TSTypeReference") {
        roles.set(key(node.typeName.right ?? node.typeName), "type");
      } else if (node.type === "Identifier" && !roles.has(key(node))) {
        if (/^Import/.test(parent?.type)) roles.set(key(node),"import");
        else if (parent?.type === "MemberExpression" && parent.property === node) roles.set(key(node),"field");
        else if (!(parent?.key === node && !parent.computed && !parent.shorthand)) roles.set(key(node),"reference");
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) {
          for (const item of child) if (item?.type) todo.push([item,node]);
        } else if (child?.type) todo.push([child,node]);
      }
    }
  } catch { roles.clear(); } // unresolved syntax is not evidence
  return roles;
}
const uses = lang => ({ source, file, patch, deadline }) => {
  const syntax = tokens(source,lang === "py",deadline,lang === "js");
  if (lang === "js" && process.env.MEMRO_FAST_CONFLICTS === "1") {
    const roles = syntaxRoles(source,file,deadline);
    if (roles.size || patch !== null) syntax.roles = roles;
  }
  return references(syntax,lang,file,patch,deadline);
};
function namedForwards(source, deadline) {
  const { v, end } = tokens(source, false, deadline, true);
  const edges = new Map();
  for (let i = 0; i < v.length; i++) {
    if (!(i % 512)) check(deadline);
    if (end[i]) { i = end[i]; continue; }
    if (v[i] !== "export" || v[i+1] !== "{") continue;
    const close = end[i+1], literal = v[close+2];
    if (!close || v[close+1] !== "from" || !/^["']\./.test(literal) || literal.at(-1) !== literal[0]) continue;
    const spec = literal.slice(1, -1);
    for (let j = i+2; j < close;) {
      const name = v[j++];
      let alias = name;
      if (v[j] === "as") { alias = v[j+1]; j += 2; }
      if ((j === close || v[j] === ",") && name !== "default" && alias !== "default" &&
          identifier.test(name) && identifier.test(alias)) {
        edges.set(alias, edges.has(alias) ? null : { name, spec });
      }
      while (j < close && v[j] !== ",") j++;
      j++;
    }
    i = close;
  }
  return edges;
}

export const symbolParsers = [
  { matches: file => /\.[cm]?[jt]sx?$/i.test(file), parse: (s, deadline) => braces(s, false, deadline), uses: uses("js"), forwards: namedForwards },
  { matches: file => /\.go$/i.test(file), parse: (s, deadline) => braces(s, true, deadline), uses: uses("go") },
  { matches: file => /\.pyi?$/i.test(file), parse: python, uses: uses("py") },
];

const comparisons = [["parameters", "parameters"], ["result", "return_type"], ["shape", "type"], ["modifiers", "modifiers"]];
const key = row => JSON.stringify([row.owner, row.kind, row.name]);
const fingerprint = row => JSON.stringify([row.owner, row.kind, row.body, ...comparisons.map(([field]) => row[field])]);

function unique(rows) {
  const map = new Map();
  for (const row of rows) {
    const id = fingerprint(row);
    map.set(id, map.has(id) ? null : row);
  }
  return map;
}

// A TypeScript overload set describes one symbol. Retain all signatures
// instead of treating the previous declarations as newly added overloads.
function declarations(rows) {
  const sets = new Map();
  for (const row of rows) {
    const id = key(row);
    if (!sets.has(id)) sets.set(id, []);
    sets.get(id).push(row);
  }
  return [...sets.values()].map(set => {
    if (set.length === 1) return set[0];
    const row = { ...set[0] };
    for (const field of ["parameters", "result", "body", "shape", "modifiers"]) {
      row[field] = JSON.stringify(set.map(item => item[field]));
    }
    return row;
  });
}

function compare(file, previous, before, after) {
  const old = new Map(before.map(row => [key(row), row]));
  const current = new Set(after.map(key));
  const removed = unique(before.filter(row => !current.has(key(row))));
  const added = unique(after.filter(row => !old.has(key(row))));
  const out = [];
  function emit(row, changes, from) {
    if (!changes.length || (row.kind === "constant" && !row.exported && !from?.exported)) return;
    // A rebase can preserve an API across different commits and bodies.
    // Never fingerprint constant values or the old side of a rename/removal.
    const changed = changes.some(change => change !== "body");
    const id = changed && previous === file && row.kind !== "constant" &&
      (row.kind !== "method" || identifier.test(row.owner)) &&
      !changes.includes("removed") && !changes.includes("renamed")
      ? createHash("sha256").update(JSON.stringify(["memro-contract-v6", file, row.kind, row.name,
        row.owner, row.exported, ...comparisons.map(([field]) => row[field])])).digest("hex").slice(0, 32) : "";
    out.push({ file, name: row.name, kind: row.kind, ...(row.owner && { owner: row.owner }),
      ...(from && from.name !== row.name && { previous_name: from.name }),
      ...(previous !== file && { previous_file: previous }),
      contract_changed: changed, changes, ...(id && { contract_id: id }) });
  }
  for (const row of after) {
    let from = old.get(key(row));
    if (!from) {
      const id = fingerprint(row);
      if (added.get(id)) from = removed.get(id);
    }
    if (!from) { emit(row, ["added"]); continue; }
    old.delete(key(from));
    const changes = [];
    if (row.name !== from.name) changes.push("renamed");
    // Go callers import the package, so a file moved inside it breaks none of them.
    const samePackage = file.endsWith(".go") && path.posix.dirname(file) === path.posix.dirname(previous);
    if (previous !== file && !samePackage) changes.push("moved");
    if (row.exported !== from.exported) changes.push(row.exported ? "exported" : "unexported");
    for (const [field, reason] of comparisons) if (row[field] !== from[field]) changes.push(reason);
    if (!changes.length && row.body !== from.body) changes.push("body");
    emit(row, changes, from);
  }
  for (const row of old.values()) emit(row, ["removed"]);
  return out;
}

function hunkSymbols(file, patch) {
  const names = new Set();
  for (const [, header] of patch.matchAll(/^@@ [^@\n]+ @@ (.+)$/gm)) {
    const name = header.match(/\b(?:fn|def|func|function|sub)\s+([\w$]+)/)?.[1]
      || header.match(/([\w$]+)\s*\(/)?.[1];
    if (name && !["if", "while", "for", "switch", "catch"].includes(name)) names.add(name);
  }
  return [...names].map(name => ({ file, name, kind: "function", contract_changed: null, changes: ["hunk"] }));
}

export function symbolsInFile({ file, previous = file, before = "", after = "", patch = "",
  parsers = symbolParsers, deadline = Infinity }) {
  const parser = parsers.find(p => p.matches(file));
  if (!parser) return hunkSymbols(file, patch);
  if (before.length > MAX_FILE || after.length > MAX_FILE || before.includes("\0") || after.includes("\0")) return [];
  const parse = source => source ? declarations(parser.parse(source, deadline)) : [];
  return compare(file, previous, parse(before), parse(after));
}

// Use the NUL-delimited raw records for filenames (including tabs and spaces).
// Git emits the matching patches in the same order after the double NUL.
function filesInDiff(diff) {
  const split = diff.indexOf("\0\0");
  if (split < 0) return [];
  const raw = diff.slice(0, split).split("\0");
  const patches = diff.slice(split + 2).split(/^diff --git /m);
  const files = [];
  for (let i = 0, n = 1; i < raw.length && n <= MAX_FILES; n++) {
    const [mode, target, old, head, status] = raw[i++].split(" ");
    const previous = raw[i++], file = /^[RC]/.test(status) ? raw[i++] : previous;
    if (!file || !/^:(?:100\d{3}|000000)$/.test(mode) || !/^(?:100\d{3}|000000)$/.test(target)) continue;
    files.push({ file, previous, old, head, patch: patches[n] || "" });
  }
  return files;
}

function git(cwd, deadline, args, input) {
  check(deadline);
  return new Promise((resolve, reject) => {
    const timeout = Math.max(1, deadline - Date.now());
    const child = execFile("git", args, { cwd, encoding: "buffer", timeout, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" } },
      (err, out) => err ? reject(err) : resolve(out));
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
}

const oid = value => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
async function readBlobs(run, files, parsers) {
  const ids = new Set();
  for (const { file, old, head } of files) {
    if (!parsers.some(p => p.matches(file))) continue;
    for (const id of [old, head]) if (oid(id) && !/^0+$/.test(id)) ids.add(id);
  }
  return readObjects(run, ids);
}

async function readObjects(run, ids) {
  const blobs = new Map();
  if (!ids.size) return blobs;
  const data = await run(["cat-file", "--batch"], [...ids].join("\n") + "\n");
  let offset = 0;
  for (const id of ids) {
    const end = data.indexOf(10, offset);
    const [hash, type, size] = data.toString("ascii", offset, end).split(" ");
    if (hash !== id || type !== "blob" || !numeric.test(size)) throw new Error("missing blob");
    const stop = end + 1 + Number(size);
    if (stop >= data.length) throw new Error("short blob");
    blobs.set(id, Number(size) <= MAX_FILE ? data.toString("utf8", end + 1, stop) : null);
    offset = stop + 1;
  }
  return blobs;
}

async function treeIndex(run, head) {
  let raw;
  try { raw = await run(["ls-tree", "-rz", "--full-tree", head]); }
  catch (err) {
    if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return new Map();
    throw err;
  }
  const tree = new Map();
  for (const entry of raw.toString("utf8").split("\0")) {
    const match = entry.match(/^100\d{3} blob ([a-f0-9]+)\t([\s\S]+)$/);
    if (match) tree.set(match[2], match[1]);
  }
  return tree;
}

async function definitions(run, files, parsers, deadline) {
  const blobs = await readBlobs(run, files, parsers);
  const rows = [];
  for (const f of files) {
    check(deadline);
    const before = blobs.get(f.old), after = blobs.get(f.head);
    if (before === null || after === null) continue;
    rows.push(...symbolsInFile({ ...f, before, after, parsers, deadline }));
  }
  return rows;
}

// Supply pinned head and mergeBase IDs from a status probe for a Git-free
// cache hit. Otherwise resolve the requested branch before calculating its base.
export const changedSymbols = (cwd, options) => scanSymbols("changed", cwd, options);
export const usedSymbols = (cwd, options) => scanSymbols("used", cwd, options);

async function scanSymbols(mode, cwd, { base = "main", head = "HEAD", mergeBase,
  budgetMs = 1500, deadline = Infinity, parsers = symbolParsers, onFailure } = {}) {
  deadline = Math.min(deadline, Date.now() + budgetMs);
  const run = (args, input) => git(cwd, deadline, args, input);
  try {
    check(deadline);
    if (!oid(head)) head = (await run(["rev-parse", "--verify", "--end-of-options", head + "^{commit}"])).toString().trim();
    if (!oid(head)) return [];
    if (!mergeBase) mergeBase = (await run(["merge-base", "--", base, head])).toString().trim();
    if (!oid(mergeBase) || mergeBase === head) return [];
    const cache = path.join(memroHome(), ".memro", "symbols", mode === "used" ? (process.env.MEMRO_FAST_CONFLICTS === "1" ? "typed-v2" : "used-v2") : "v8",
      (mode === "used" ? "used-" : "") + mergeBase + "-" + head + ".json");
    if (parsers === symbolParsers) {
      try {
        const saved = JSON.parse(await fs.promises.readFile(cache, "utf8"));
        if (Array.isArray(saved)) return saved;
      } catch { /* absent or interrupted cache write */ }
    }
    const [diff, tree] = await Promise.all([
      run(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative",
        "--find-renames", "--raw", "--no-abbrev", "-z", "--patch", "--unified=0", mergeBase, head, "--"]),
      mode === "used" ? treeIndex(run, head) : null,
    ]);
    const files = filesInDiff(diff.toString("utf8"));
    // Even when the full tree is too large to index, the diff supplies
    // the new blob IDs, so name-only references are still available.
    if (tree && !tree.size) {
      for (const f of files) if (oid(f.head) && !/^0+$/.test(f.head)) tree.set(f.file, f.head);
    }
    const read = async paths => {
      const ids = new Map(Array.from(paths, file => [file, tree.get(file)]));
      const blobs = await readObjects(run, new Set(ids.values()));
      return new Map([...ids].map(([file, id]) => [file, blobs.get(id)]));
    };
    const rows = mode === "used"
      ? await usedInTree({ files, tree, read, parsers, deadline })
      : await definitions(run, files, parsers, deadline);
    // Schema, route and env contracts come from the same diff (#291).
    rows.push(...(mode === "used" ? contractUses(files) : contractChanges(files)));
    check(deadline);
    if (parsers === symbolParsers) {
      const tmp = cache + "." + randomUUID();
      try {
        await fs.promises.mkdir(path.dirname(cache), { recursive: true, mode: 0o700 });
        await fs.promises.writeFile(tmp, JSON.stringify(rows), { mode: 0o600 });
        await fs.promises.rename(tmp, cache);
      } catch { await fs.promises.rm(tmp, { force: true }).catch(() => {}); }
    }
    return rows;
  } catch {
    // Git errors can contain paths or source. Use the existing rate-limited diagnostic.
    debugFailure(mode + "-symbols", Date.now() >= deadline ? "budget exhausted" : "scan unavailable");
    onFailure?.();
    return [];
  }
}
