// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Reference analysis consumes the same tokens as the declaration parsers.
// Keep repo paths POSIX even when the hook runs on Windows.
import { posix as path } from "node:path";

const id = s => !!s && /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(s);
const quoted = s => /^["'\x60]/.test(s);
const control = new Set("if for while switch catch with function func def class return new throw import require super this typeof delete await async yield try except elif match case range defer go make len cap append print println int str bool string number float void error any interface map chan select const var let type".split(" "));

function addedLines(patch) {
  const lines = new Set();
  let line;
  for (const part of patch.split("\n")) {
    const hunk = part.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) line = Number(hunk[1]) - 1;
    else if (line != null && part.startsWith("+")) lines.add(line++);
    else if (line != null && part.startsWith(" ")) line++;
  }
  return lines;
}

// Imports on untouched lines still establish bindings for later changed lines.
function imports(t, lang, changed, emit, deadline) {
  const { v, line, end, statement } = t;
  const bindings = new Map(), skip = new Set();
  const bind = (at, name, local, spec, namespace = false, moduleAt = at, named = false) => {
    if (!name || !spec) return;
    if (local) bindings.set(local, { name, spec, namespace, named });
    if (changed.has(line[at])) emit(at, name, "import", spec, "", named);
    else if (changed.has(line[moduleAt])) emit(moduleAt, name, "import", spec, "", named);
  };
  for (let i = 0; i < v.length; i++) {
    if (Date.now() >= deadline) throw new Error("import budget");
    if (lang === "js" && ["const", "let", "var"].includes(v[i])) {
      const eq = (end[i + 1] ?? (i + 1)) + 1;
      if (v[eq] === "=" && v[eq + 1] === "require" && v[eq + 2] === "(" && quoted(v[eq + 3])) {
        const spec = v[eq + 3].slice(1, -1);
        if (v[i + 1] === "{") {
          for (let j = i + 2; j < eq - 1; j++) {
            if (!id(v[j])) continue;
            const alias = v[j + 1] === ":" ? v[j + 2] : "";
            bind(j, v[j], alias || v[j], spec, false, eq + 3);
            if (alias) j += 2;
          }
        } else bind(i + 1, v[i + 1], v[i + 1], spec, true, eq + 3);
        for (let j = i; j <= eq + 4; j++) skip.add(j);
        i = eq + 4;
        continue;
      }
    }
    if (v[i] !== "import" && !(lang === "py" && v[i] === "from")) continue;
    if (v[i - 1] === "." || (lang === "js" && v[i + 1] === "(")) continue;
    const limit = statement(i, v.length);
    if (lang === "go") {
      for (let j = i + 1; j < limit; j++) {
        if (!quoted(v[j])) continue;
        const spec = v[j].slice(1, -1);
        const alias = id(v[j - 1]) && v[j - 1] !== "import" ? v[j - 1] : path.basename(spec);
        bind(j, path.basename(spec), alias, spec, true);
      }
    } else if (lang === "py") {
      let j = i + 1, spec = "";
      if (v[i] === "from") {
        while (j < limit && v[j] !== "import") spec += v[j++];
        j++;
      }
      while (j < limit) {
        if (!id(v[j])) { j++; continue; }
        const at = j;
        let name = v[j++];
        while (v[j] === "." && id(v[j + 1])) { name += "." + v[j + 1]; j += 2; }
        const alias = v[j] === "as" ? v[j + 1] : "";
        if (alias) j += 2;
        if (spec) bind(at, name, alias || name, spec, false, i);
        else bind(at, name.split(".").at(-1), alias || name, name, true);
      }
    } else {
      let source = i + 1;
      while (source < limit && !quoted(v[source])) source++;
      if (source >= limit) continue;
      const spec = v[source].slice(1, -1);
      if (source === i + 1) bind(source, path.basename(spec), "", spec, true);
      let named = false;
      for (let j = i + 1; j < source; j++) {
        if (v[j] === "{") named = true;
        if (v[j] === "*") { bind(j, v[j + 2], v[j + 2], spec, true, source); j += 2; continue; }
        if (!id(v[j]) || ["type", "from", "as"].includes(v[j])) continue;
        const alias = v[j + 1] === "as" ? v[j + 2] : "";
        bind(j, v[j], alias || v[j], spec, false, source, named);
        if (alias) j += 2;
      }
    }
    for (let j = i; j < limit; j++) skip.add(j);
    i = limit - 1;
  }
  return { bindings, skip };
}

// Record lexical ranges rather than suppressing a name throughout the file
// when a parameter or a variable shadows an import in only one function.
function locals(t, lang, skip, bindings, deadline) {
  const { v, line, col, end, next, statement } = t;
  const scopes = [], names = new Map(), receivers = new Set();
  const declare = (at, start = 0, stop = v.length) => {
    if (!id(v[at])) return;
    skip.add(at);
    if (!names.has(v[at])) names.set(v[at], []);
    // Retain simple receiver annotations for field reads (u auth.User,
    // user: User). No attempt to infer arbitrary expression types.
    let j = at + 1;
    if (lang === "go" && v[j] === ":=") j++;
    if (lang === "go" && v[j] === "*") j++;
    if (lang !== "go" && v[j] === ":") j++;
    const qualified = v[j + 1] === "." && id(v[j + 2]);
    const binding = bindings.get(v[j]);
    const receiver = binding ? { name: qualified ? v[j + 2] : binding.name, spec: binding.spec } : null;
    names.get(v[at]).push({ start, stop, receiver });
  };
  for (let i = 0; i < v.length; i++) {
    if (Date.now() >= deadline) throw new Error("scope budget");
    while (scopes.length && scopes.at(-1)[1] <= i) scopes.pop();
    if (skip.has(i)) continue;
    const here = scopes.at(-1) || [0, v.length];
    if (lang !== "py" && v[i] === "{" && end[i]) scopes.push([i, end[i]]);
    if (["class", "type", "interface", "function", "def", "func", "var", "let", "const", "enum"].includes(v[i])) {
      if (lang === "js" && ["{", "["].includes(v[i + 1]) && end[i + 1]) {
        for (let j = i + 2; j < end[i + 1]; j++) {
          if (v[j + 1] !== ":" && [",", "{", "[", ":"].includes(v[j - 1])) declare(j, ...here);
        }
      } else declare(i + 1, ...here);
    }
    if (lang === "py" && v[i + 1] === "=" && v[i + 2] !== "=" && v[i - 1] !== "." &&
        (i === 0 || line[i - 1] !== line[i] || v[i - 1] === ";")) declare(i, ...here);
    if (lang === "go" && v[i + 1] === ":=") declare(i, i, here[1]);
    if (lang === "js" && id(v[i]) && v[i + 1] === "=>") declare(i, i, statement(i, v.length));
    if (v[i] !== "(" || !end[i]) continue;
    const close = end[i];
    if (lang === "go" && v[i - 1] === "func") receivers.add(close);
    const named = ["function", "def", "func"].includes(v[i - 2]);
    const method = lang !== "py" && id(v[i - 1]) && !control.has(v[i - 1]) &&
      (lang === "go" ? receivers.has(i - 2) : ["{", ":"].includes(v[close + 1]) && v[i - 2] !== ".");
    const arrow = v[close + 1] === "=>";
    if (!named && !arrow && !method && v[i - 1] !== "func") continue;
    if (method && !named) skip.add(i - 1);
    let stop = here[1];
    if (lang === "py") {
      const indent = col[v[i - 3] === "async" ? i - 3 : i - 2];
      stop = close + 1;
      while (stop < here[1] && (line[stop] === line[close] || col[stop] > indent)) stop++;
      scopes.push([i, stop]);
    } else {
      let body = close + (arrow ? 2 : 1);
      if (arrow && v[body] !== "{") stop = statement(body, v.length);
      else {
        while (body < stop && !["{", ";"].includes(v[body])) body = next(body);
        stop = end[body] || body;
      }
    }
    let first = true;
    for (let j = i + 1; j < close; j = next(j)) {
      if (first && id(v[j])) { declare(j, i, stop); first = false; }
      if (v[j] === ",") first = true;
    }
  }
  return (name, index) => names.get(name)?.findLast(s => index >= s.start && index < s.stop);
}

export function references(t, lang, file, patch, deadline) {
  const { v, line, end } = t;
  // A local edit check needs calls even on lines outside the diff.
  const changed = patch === null ? new Set(line) : addedLines(patch);
  const conditionalEnds = new Set();
  if (patch === null && lang === "js") {
    for (let i = 0; i < v.length; i++) if (v[i] === "if" && v[i+1] === "(") conditionalEnds.add(end[i+1]);
  }
  if (!changed.size) return [];
  const rows = new Map();
  function emit(at, name, kind, spec = "", owner = "", named = false) {
    if (t.roles && kind !== "import") {
      kind = t.roles.get(line[at] + ":" + t.col[at]);
      if (!kind) return;
    }
    const row = { file, name, kind, line: line[at] + 1, spec, lang, owner, named };
    // A default binding and a named alias can share a line and spelling
    // but only the named binding follows a re-export.
    rows.set(JSON.stringify([row.line, name, kind, spec, owner, named]), row);
  }
  const { bindings, skip } = imports(t, lang, changed, emit, deadline);
  const local = locals(t, lang, skip, bindings, deadline);
  const structs = [];
  for (let i = 0; i < v.length; i++) {
    if (!(i % 512) && Date.now() >= deadline) throw new Error("reference budget");
    while (structs.length && structs.at(-1).stop <= i) structs.pop();
    if (lang === "go" && v[i] === "{" && end[i] && id(v[i - 1]) && /^\p{Lu}/u.test(v[i - 1])) {
      structs.push({ stop: end[i], name: v[i - 1], spec: v[i - 2] === "." ? bindings.get(v[i - 3])?.spec : "" });
    }
    const name = v[i], prev = v[i - 1], next = v[i + 1];
    if (!changed.has(line[i]) || skip.has(i) || !id(name)) continue;
    const member = prev === ".";
    if (!member && local(name, i)) continue;
    if (!member && !bindings.has(name) && (control.has(name) ||
        (lang === "js" && ["Function", "Array", "Object", "Promise", "String", "Boolean", "Number"].includes(name)))) continue;
    let alias = member ? v[i - 2] : name;
    if (member && ["self", "this", "cls"].includes(alias)) continue;
    if (member && lang === "js" && alias === "?") alias = v[i - 3];
    if (member && lang === "py") {
      // "import pkg.auth" binds a dotted namespace, unlike "import pkg.auth as a".
      for (let j = i - 3; j > 0 && v[j] === "." && id(v[j - 1]) && i - j < 32; j -= 2) {
        alias = v[j - 1] + "." + alias;
      }
      if (next === "." && bindings.has(alias + "." + name)) continue;
    }
    const variable = local(alias, i);
    const binding = variable ? variable.receiver : bindings.get(alias);
    const call = next === "(" || (next === "<" && v[i + 3] === ">" && v[i + 4] === "(") ||
      (next === "?" && v[i + 2] === "." && v[i + 3] === "(");
    const type = ["new", "extends", "implements", "instanceof", "as", "->"].includes(prev) ||
      (prev === ":" && lang !== "go" && (binding || /^\p{Lu}/u.test(name))) ||
      (/^\p{Lu}/u.test(name) && (!member || binding?.namespace) && (binding || lang === "go" || prev === "["));
    const struct = structs.at(-1);
    if (struct && next === ":" && [",", "{"].includes(prev)) {
      emit(i, name, "field", struct.spec, struct.name);
      continue;
    }
    if (!member && next === "." && binding?.namespace) continue;
    if (!member && next === ":" && ["{", ","].includes(prev)) continue;
    if (!member && !call && !type && !binding) continue;
    // A call statement consumes its arguments but discards the result.
    // Walk to the beginning of a qualified callee, never across a binding.
    let start = i;
    while (start >= 2 && v[start-1] === "." && id(v[start-2])) start -= 2;
    const close = next === "(" ? end[i+1] : undefined;
    const discarded = close != null && (start === 0 || [";", "{", "}"].includes(v[start-1]) ||
      line[start-1] < line[start] && !["=", "(", ",", "return", "=>"].includes(v[start-1])) &&
      (close+1 === v.length || [";", "}"].includes(v[close+1]) || line[close+1] > line[close]);
    const liveJS = patch === null && lang === "js";
    const chained = close != null && (v[close+1] === "." || v[close+1] === "?" && v[close+2] === ".");
    const consumed = liveJS && (chained || ["&","|","+","-","*","/","%","?","^","<",">"].includes(v[start-1]) ||
      v[start-1] === "{" && v[start-2] === ">" && /[jt]sx$/i.test(file));
    const conditional = conditionalEnds.has(start-1) && close != null &&
      (close+1 === v.length || [";", "}"].includes(v[close+1]) || line[close+1] > line[close]);
    const kind = call ? ((discarded || conditional) && !consumed && process.env.MEMRO_FAST_CONFLICTS === "1" ? "statement" : "call") : type ? "type" : member ? "field" : "reference";
    const owner = member && binding && !binding.namespace ? binding.name : "";
    emit(i, !member && binding ? binding.name : name, kind, binding?.spec, owner, !member && binding?.named);
  }
  return [...rows.values()];
}

const firstFile = (tree, candidates) => candidates.find(file => tree.has(file));

function jsFile(tree, file, spec) {
  if (!spec.startsWith(".")) return;
  const root = path.join(path.dirname(file), spec);
  const exts = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
  const candidates = [root];
  if (/\.[cm]?jsx?$/.test(root)) candidates.push(root.replace(/j(sx?)$/, "t$1"));
  for (const base of [root, path.join(root, "index")]) for (const ext of exts) candidates.push(base + ext);
  return firstFile(tree, candidates);
}

// Follow one explicit named edge. Never guess through export *, default
// bindings, or names with more than one source. No recursive graph walk.
async function forwarding(refs, tree, sources, read, parsers, deadline) {
  const index = new Map();
  const parser = parsers.find(p => p.forwards);
  const candidates = new Set();
  for (const ref of refs) {
    if (ref.lang !== "js" || !ref.spec) continue;
    ref.direct = jsFile(tree, ref.file, ref.spec);
    if (ref.named && ref.direct && candidates.size < 32 && parser?.matches(ref.direct)) candidates.add(ref.direct);
  }
  if (!candidates.size) return index;
  const missing = [...candidates].filter(file => !sources.has(file));
  const extra = missing.length ? await read(missing).catch(err => {
    if (err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw err;
    return new Map();
  }) : new Map();
  for (const file of candidates) {
    const source = sources.get(file) ?? extra.get(file);
    if (!source || source.includes("\0") || !source.includes("export")) continue;
    if (Date.now() >= deadline) break;
    try { index.set(file, parser.forwards(source, deadline)); }
    catch (err) {
      if (Date.now() < deadline) throw err;
      break; // The live hook can still use previously resolved direct calls.
    }
  }
  return index;
}

function pyFile(tree, file, spec, name) {
  const dots = spec.match(/^\.+/)?.[0].length || 0;
  let dir = dots ? path.dirname(file) : ".";
  for (let i = 1; i < dots; i++) dir = path.dirname(dir);
  const root = path.join(dir, spec.slice(dots).replaceAll(".", "/"));
  for (const base of [path.join(root, name), root]) {
    const result = firstFile(tree, [base + ".py", path.join(base, "__init__.py"), base + ".pyi"]);
    if (result) return result;
  }
}

function moduleFile(tree, file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    const mod = path.join(dir, "go.mod");
    if (tree.has(mod)) return mod;
    if (dir === ".") return;
  }
}

function packageDir(tree, sources, file, spec) {
  if (!spec) return path.dirname(file);
  const mod = moduleFile(tree, file);
  const name = sources.get(mod)?.match(/^\s*module\s+"?([^\s"]+)/m)?.[1];
  if (!name || !(spec === name || spec.startsWith(name + "/"))) return;
  return path.join(path.dirname(mod), spec.slice(name.length));
}

// Never consult the working tree. Resolution uses the same pinned tree and
// object reader as the changed files, including the nearest Go module.
export async function usedInTree({ files, tree, forwardTree = tree, read, parsers, deadline }) {
  const inputs = new Set();
  for (const { file } of files) {
    if (!tree.has(file) || !parsers.some(p => p.uses && p.matches(file))) continue;
    inputs.add(file);
    if (file.endsWith(".go")) {
      const mod = moduleFile(tree, file);
      if (mod) inputs.add(mod);
    }
  }
  const sources = await read(inputs);
  const refs = [], dirs = new Set();
  for (const { file, patch } of files) {
    const source = sources.get(file);
    if (!source || source.includes("\0")) continue;
    const parser = parsers.find(p => p.matches(file));
    if (!parser?.uses) continue; // go.mod may itself be in the diff
    for (const ref of parser.uses({ source, file, patch, deadline })) {
      if (patch === null && ref.kind !== "call" && ref.kind !== "statement") continue;
      if (ref.lang === "go") {
        ref.dir = packageDir(tree, sources, file, ref.spec);
        if (ref.dir) dirs.add(ref.dir);
      }
      refs.push(ref);
    }
  }
  const packages = new Map();
  if (dirs.size) {
    const go = parsers.find(p => p.matches("file.go"));
    const candidates = [];
    for (const file of tree.keys()) {
      if (file.endsWith(".go") && !file.endsWith("_test.go") && dirs.has(path.dirname(file))) candidates.push(file);
    }
    // A package can span many files. Bind only unique declarations, and
    // never infer uniqueness from a partial package.
    if (candidates.length <= 100) {
      const extra = await read(candidates.filter(file => !sources.has(file))).catch(err => {
        if (err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw err;
        return new Map(); // keep name-only references when the package is too large
      });
      for (const file of candidates) {
        const dir = path.dirname(file);
        if (!packages.has(dir)) packages.set(dir, new Map());
        const index = packages.get(dir);
        const source = sources.get(file) ?? extra.get(file);
        if (source == null) { packages.set(dir, null); continue; }
        if (!index) continue;
        for (const { name, owner } of go.parse(source, deadline)) {
          const key = owner ? owner + "." + name : name;
          if (!index.has(key)) index.set(key, file);
          else if (index.get(key) !== file) index.set(key, null);
        }
      }
    }
  }
  const forwards = await forwarding(refs, tree, sources, read, parsers, deadline);
  const rows = [];
  for (const ref of refs) {
    const { file, line, kind, lang, spec, dir, owner } = ref;
    let name = ref.name;
    let target;
    if (lang === "go") {
      const key = owner && (kind === "call" || kind === "statement") ? owner + "." + name : owner || name;
      target = packages.get(dir)?.get(key);
    }
    else if (spec && lang === "js") {
      target = ref.direct;
      const edge = ref.named && forwards.get(target)?.get(name);
      const origin = edge && jsFile(forwardTree, target, edge.spec);
      if (origin && origin !== target) { target = origin; name = edge.name; }
    }
    else if (spec && lang === "py") target = pyFile(tree, file, spec, owner || name);
    if (target !== file) rows.push({ file, line, name, kind, ...(target && { defined_in: target }) });
  }
  return rows;
}
