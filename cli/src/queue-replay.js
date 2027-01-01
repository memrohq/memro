// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";

const modules = "cli/src/clients.js";

// Only literal, unique module names. Keep all text outside this declaration
// byte-for-byte and reject deletions, moves, expressions and duplicate adds.
export function combineModules(base, left, right) {
  const parse = text => {
    const start = "export const HOOK_MODULES = Object.freeze([\n";
    const parts = text.split(start);
    if (parts.length !== 2 || text.includes("\ufffd")) return null;
    const end = parts[1].indexOf("\n]);");
    if (end < 0) return null;
    const body = parts[1].slice(0, end);
    if (!/^(?:\s*"[\w.-]+\.js",)+\s*$/.test(body)) return null;
    const items = JSON.parse("[" + body.trim().slice(0, -1) + "]");
    if (new Set(items).size !== items.length) return null;
    return { before: parts[0] + start, after: parts[1].slice(end), items };
  };
  const original = parse(base), a = parse(left), b = parse(right);
  if (!original || !a || !b) return null;
  const slots = Array.from({ length: original.items.length + 1 }, () => []);
  const names = new Set(original.items);
  for (const side of [a, b]) {
    if (side.before !== original.before || side.after !== original.after || side.items.length <= original.items.length) return null;
    let pos = 0;
    for (const item of side.items) {
      if (original.items[pos] === item) pos++;
      else if (names.has(item)) return null;
      else {
        names.add(item);
        slots[pos].push(item);
      }
    }
    if (pos !== original.items.length) return null;
  }
  const items = slots.flatMap((slot, i) => slot.concat(original.items.slice(i, i + 1)));
  return original.before + items.map(item => "  " + JSON.stringify(item) + ",").join("\n") + original.after;
}

function resolveModules(run, tree, commits) {
  const versions = commits.map(commit => {
    if (!run(["ls-tree", commit, "--", modules]).startsWith("100644 blob ")) return "";
    return run(["cat-file", "blob", commit + ":" + modules]);
  });
  const combined = combineModules(...versions);
  if (!combined) return null;
  const blob = run(["hash-object", "-w", "--stdin"], combined).trim();
  run(["read-tree", tree]);
  run(["update-index", "--add", "--cacheinfo", "100644", blob, modules]);
  return run(["write-tree"]).trim();
}

// Equivalent to a linear rebase. Give merge-tree the original parent as
// the explicit base for each commit, even when a stacked parent was rewritten.
// Tests may run only through the explicitly supplied isolated verifier.
export function replayQueue(queue, dir, target, invoke, verify) {
  const run = (args, input, env) => {
    const result = invoke(args, input, env);
    if (result.status !== 0) throw new Error("Queue replay failed at git " + args[0] + ". Check local objects and Git support.");
    return result.stdout;
  };
  const { landed } = queue;
  if (landed && (invoke(["merge-base", "--is-ancestor", landed.commit, target]).status !== 0 ||
      invoke(["cat-file", "-e", landed.head + "^{commit}"]).status !== 0)) {
    throw new Error("Cannot confirm the landing on the current target. Refresh the target and original parent commits.");
  }
  const applied = new Set();
  let tip = target;
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const row of queue.order) {
    if (row.after.some(parent => !applied.has(parent))) {
      row.check = "waiting for predecessor";
      continue;
    }
    if (!Number.isSafeInteger(row.number) || row.number < 1 || ![row.head, row.baseTip].every(id =>
      typeof id === "string" && id.length === target.length && /^[a-f0-9]+$/.test(id))) throw new Error("Invalid PR identity.");
    // A changed stack base can make an old parent's commits look like the
    // child's own work. Never replay that ambiguous range automatically.
    const base = row.base === queue.target ? target : row.baseTip;
    const range = base + ".." + row.head;
    // A squash or rebase leaves the original PR commits outside the target's
    // ancestry. Exclude them even if GitHub already changed the child's base.
    const exclude = landed && row.base === queue.target ? ["^" + landed.head] : [];
    const history = invoke(["rev-list", "--reverse", "--parents", range, ...exclude]);
    if (history.status !== 0) {
      row.check = "missing local commit";
      continue;
    }
    const child = row.retargetFrom || (landed && row.baseTip === landed.head);
    const expected = row.base === queue.target && !child ? target : row.head;
    if (invoke(["merge-base", "--is-ancestor", row.baseTip, expected]).status !== 0) {
      row.check = "review changed stack parent";
      continue;
    }
    const commits = history.stdout.trim().split("\n").filter(Boolean).map(line => line.split(" "));
    if (!commits.length || commits.some(parts => parts.length !== 2) ||
        invoke(["merge-base", base, row.head]).status !== 0) {
      row.check = "review non-linear, empty or unrelated history";
      continue;
    }
    let current = tip;
    const resolved = [];
    for (const [commit, parent] of commits) {
      const result = invoke(["-c", "merge.conflictStyle=diff3", "merge-tree", "--write-tree",
        "--name-only", "-z", "--merge-base=" + parent, current, commit]);
      const [tree, ...names] = (result.stdout || "").split("\0");
      if (![0, 1].includes(result.status) || !/^[a-f0-9]+$/.test(tree) || tree.length !== target.length) {
        throw new Error("Cannot replay commit " + commit + ". Git merge-tree must support --merge-base.");
      }
      let picked = tree;
      if (result.status === 1) {
        const files = names.slice(0, names.indexOf(""));
        picked = files.length === 1 && files[0] === modules && resolveModules(run, tree, [parent, current, commit]);
        if (!picked) {
          row.check = "conflict";
          row.conflicts = files;
          row.stoppedAt = commit;
          // Keep code out of the command output. Review the two diffs locally.
          for (const [side, ref] of [["queue", current], ["incoming", commit]]) {
            const patch = run(["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-color",
              parent, ref, "--", ...files]);
            fs.writeFileSync(path.join(dir, row.number + "-" + side + ".diff"), patch, { flag: "wx", mode: 0o600 });
          }
          break;
        }
        resolved.push(commit);
      }
      const raw = run(["cat-file", "commit", commit]);
      const author = /^author (.*) <([^>]+)> (\d+ [+-]\d{4})$/m.exec(raw.split("\n\n", 1)[0]);
      if (!author || raw.includes("\ufffd") || !raw.includes("\n\n")) throw new Error("Cannot preserve commit metadata for " + commit);
      current = run(["commit-tree", picked, "-p", current], raw.slice(raw.indexOf("\n\n") + 2), {
        GIT_AUTHOR_NAME: author[1], GIT_AUTHOR_EMAIL: author[2], GIT_AUTHOR_DATE: author[3],
        GIT_COMMITTER_NAME: "Memro", GIT_COMMITTER_EMAIL: "queue@example.invalid",
      }).trim();
    }
    if (row.check === "conflict") continue;
    row.check = "replayed";
    row.replayedOnto = tip;
    row.replayedHead = current;
    row.commits = commits.length;
    row.tree = run(["rev-parse", current + "^{tree}"]).trim();
    row.resolvedModuleLists = resolved;
    row.testsRequired = true;
    if (verify) {
      row.tests = verify(row.tree, run);
      if (row.tests.status !== "passed") {
        row.check = "verification failed";
        continue;
      }
      row.testsRequired = false;
    }
    run(["update-ref", "refs/heads/memro/queue/" + row.number, current]);
    tip = current;
    applied.add(row.number);
  }
  if (verify && applied.size === queue.order.length && !queue.review.length) queue.verification = "passed";
  if (applied.size) run(["bundle", "create", path.join(dir, "queue.bundle"), "--branches", "^" + target]);
  fs.writeFileSync(path.join(dir, "queue.json"), JSON.stringify(queue, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}
