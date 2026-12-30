// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "../src/child.js";
import { parseArgs } from "../src/cli.js";
import { repoIdentity } from "../src/hook.js";
import { taskCommand } from "../src/tasks.js";
import { orderPRs } from "../src/task-queue.js";
import { rehearse } from "../src/queue-check.js";
import { combineModules } from "../src/queue-replay.js";

const repo = "acme/shop";
const pr = (number, base = "main", file = "file-" + number) => ({
  number, baseRefName: base, headRefName: "b" + number, isCrossRepository: false, isDraft: false,
  createdAt: new Date(number * 1000).toISOString(), changedFiles: 1, files: [{ path: file }],
});
const task = (n, after = []) => ({ id: "t" + n, repo: "shop", state: "ready", after,
  result: { pr_url: "https://github.com/acme/shop/pull/" + n } });
const plan = (prs, tasks = [], leases = []) => orderPRs({ repo, target: "main", prs, tasks, leases });
const numbers = rows => rows.map(r => r.number);

test("stack bases, task IDs and PR links take precedence over age", () => {
  const result = plan([pr(1, "b2"), pr(3), pr(2), pr(4)], [task(2, ["t3"]), task(3, ["pr:acme/shop#4"])]);
  assert.deepEqual(numbers(result.order), [4, 3, 2, 1]);
  assert.deepEqual(result.order.map(n => n.after), [[], [4], [3], [2]]);
  assert.equal(result.advisory, true);
});

test("cycles, unknown dependencies and forks cannot capture an independent stack", () => {
  const result = plan([pr(1, "b2"), pr(2, "b1"), pr(3), pr(4, "b3"), pr(5, "b6"),
    { ...pr(6), isCrossRepository: true }, pr(7), pr(8, "release")],
    [task(3, ["pr:elsewhere/shop#6"]), task(7, ["done"]), { id: "done", state: "completed" }]);
  assert.deepEqual(numbers(result.order), [6, 7]);
  assert.deepEqual(numbers(result.review), [1, 2, 3, 4, 5, 8]);
  assert.deepEqual(result.review[0].after, [2]);
  assert.deepEqual(result.review[3].after, [3]);
});

test("shared file hints group work and contract changes precede callers without overriding hard edges", () => {
  const agent = (i, data) => ({ resource: "agents/a" + i, status: { branch: "b" + i, ...data } });
  const symbol = { file: "pricing.ts", name: "quote" };
  const leases = [agent(1, { used_symbols: [symbol] }), agent(2, { changed_symbols: [{ ...symbol, contract_changed: true }] }),
    { holder_session: "a2", resource: "shop/cart.ts" }];
  const prs = [pr(1), pr(2), pr(3), pr(4, "main", "cart.ts")];
  const result = plan(prs, [], leases);
  assert.deepEqual(numbers(result.order), [2, 4, 1, 3]);
  assert.deepEqual(result.order[1].overlaps, [2]);
  assert.deepEqual(result.order[2].usesContractsFrom, [2]);
  assert.deepEqual(numbers(plan(prs, [task(1), task(2, ["t1"])], leases).order), [1, 2, 4, 3]);
});

test("task queue only reads the specified repo, ignores foreign claims and gives no approval", async t => {
  const requests = [];
  const { cwd, git } = fixture(t);
  git("remote", "add", "origin", "git@github.com:acme/shop.git");
  const id = repoIdentity(cwd);
  assert.ok(id);
  const deps = { api: "https://memro.test", key: "fixture", out: () => {},
    readPRs: name => { assert.equal(name, repo); return { prs: [pr(1), pr(2)], targetTip: "1".repeat(40) }; },
    fetchImpl: async (url, opts) => {
      requests.push([url, opts.method || "GET"]);
      if (url.includes("/tasks?")) return Response.json({ tasks: [{ ...task(1, ["t2"]), repo: "foreign" }] });
      return Response.json({ leases: [{ repo_id: "foreign", resource: "agents/a",
        status: { branch: "b1", used_symbols: [{ file: "api", name: "f" }] } },
        { repo_id: id, resource: "agents/b", status: { branch: "b2",
          changed_symbols: [{ file: "api", name: "f", contract_changed: true }] } }] });
    } };
  const opts = parseArgs(["task", "queue", "--repo", "Acme/Shop", "--target", "main"]);
  const result = await taskCommand(opts.args, deps);
  assert.deepEqual(numbers(result.order), [1, 2]);
  assert.deepEqual(requests, [["https://memro.test/coordination/tasks?repo=" + id, "GET"],
    ["https://memro.test/coordination/active?repo_id=" + id, "GET"]]);
  for (const args of [[], ["--repo", "../other"], ["--repo", repo, "--merge"], ["--repo", repo, "--target"], ["--repo", repo, "--check", "--replay", "out"], ["--repo", repo, "--target", "../main"]]) {
    await assert.rejects(taskCommand(["queue", ...args], deps), /Usage/);
  }
  assert.equal(requests.length, 2);
});

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "memro-stack-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8" }).trim();
  git("init", "--template=", "-q", "-b", "main");
  const commit = (file, text) => {
    fs.writeFileSync(path.join(cwd, file), text);
    git("add", "--", file);
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  const root = commit("shared.txt", "base\n");
  const branch = (n, base, file, text) => {
    git("switch", "-qc", "b" + n, base);
    const baseRefOid = git("rev-parse", base);
    return { ...pr(n, base, file), baseRefOid, headRefOid: commit(file, text) };
  };
  return { cwd, git, root, branch };
}

test("a five-PR stack touching one file rehearses in order and leaves the dirty checkout and objects intact", async t => {
  const { cwd, git, branch } = fixture(t);
  const prs = [];
  for (let n = 5; n >= 1; n--) {
    prs.push(branch(n, n === 5 ? "main" : "b" + (n + 1), "shared.txt", "revision " + n + "\n"));
  }
  const expected = git("rev-parse", "HEAD^{tree}");
  fs.writeFileSync(path.join(cwd, "shared.txt"), "uncommitted\n");
  const before = [git("show-ref"), git("count-objects", "-v"), git("status", "--porcelain")];
  const result = await taskCommand(["queue", "--repo", repo, "--check"], {
    api: "https://memro.test", key: "fake", cwd, readPRs: () => ({ prs, targetTip: git("rev-parse", "main") }), out: () => {},
    fetchImpl: async url => url.includes("/tasks?") ? Response.json({ tasks: [] }) : new Response("", { status: 403 }),
  });
  assert.deepEqual(numbers(result.order), [5, 4, 3, 2, 1]);
  assert.deepEqual(result.order.map(r => r.check), Array(5).fill("clean"));
  assert.equal(result.order.at(-1).tree, expected);
  assert.deepEqual(result.order.map(r => r.overlaps), [[], [5], [4], [3], [2]]);
  assert.deepEqual([git("show-ref"), git("count-objects", "-v"), git("status", "--porcelain")], before);
  assert.equal(fs.readFileSync(path.join(cwd, "shared.txt"), "utf8"), "uncommitted\n");
});

test("true conflict pauses only its descendants, incomplete objects stay unknown and mixed target tips stop the check", t => {
  const { cwd, root, branch } = fixture(t);
  const result = plan([branch(1, "main", "shared.txt", "A\n"), branch(2, "main", "shared.txt", "B\n"),
    branch(3, "b2", "child.txt", "child\n"), branch(4, "main", "independent.txt", "C\n"),
    { ...pr(5), baseRefOid: root, headRefOid: "1".repeat(40) }]);
  rehearse(cwd, result);
  assert.deepEqual(result.order.map(r => r.check), ["clean", "conflict", "waiting for predecessor", "clean", "missing local commit"]);
  assert.deepEqual(result.order[1].conflicts, ["shared.txt"]);
  result.order[1].baseTip = "2".repeat(40);
  assert.throws(() => rehearse(cwd, result), /Target tip/);
});

test("a moved stack base and a blocked task stay in review, including descendants", () => {
  const result = plan([{ ...pr(1), headRefOid: "a".repeat(40) }, { ...pr(2, "b1"), baseRefOid: "b".repeat(40) },
    pr(3), pr(4, "b3")], [{ ...task(3), state: "blocked" }]);
  assert.deepEqual(numbers(result.order), [1]);
  assert.deepEqual(numbers(result.review), [2, 3, 4]);
  assert.match(result.review[0].reasons[0], /base moved/);
  assert.match(result.review[1].reasons[0], /blocked/);
});

test("replay a five-PR stack on a moved target, once per commit, without updating the source", async t => {
  const { cwd, git, branch, root } = fixture(t);
  const prs = [];
  for (let n = 1; n <= 5; n++) prs.push(branch(n, n === 1 ? "main" : "b" + (n - 1), "shared.txt", "v" + n + "\n"));
  git("switch", "-q", "main");
  fs.writeFileSync(path.join(cwd, "target.txt"), "new target\n");
  git("add", "target.txt");
  git("commit", "-qm", "advance main");
  const targetTip = git("rev-parse", "HEAD");
  assert.notEqual(prs[0].baseRefOid, targetTip); // GitHub still reports the earlier base.
  const before = [git("show-ref"), git("count-objects", "-v")];
  const { args } = parseArgs(["task", "queue", "--repo", repo, "--replay", "preview"]);
  const queue = await taskCommand(args, { api: "https://memro.test", key: "fake", cwd, readPRs: () => ({ prs, targetTip }),
    out: () => {}, fetchImpl: async () => Response.json({ tasks: [], claims: [] }) });
  assert.equal(queue.order[0].replayedOnto, targetTip);
  assert.deepEqual(queue.order.map(r => r.check), Array(5).fill("replayed"));
  assert.deepEqual(queue.order.map(r => r.commits), [1, 1, 1, 1, 1]);
  assert.deepEqual([git("show-ref"), git("count-objects", "-v")], before);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, "preview/queue.json"))), queue);
  git("bundle", "verify", "preview/queue.bundle");
  git("bundle", "unbundle", "preview/queue.bundle");
  const last = queue.order.at(-1).replayedHead;
  assert.equal(git("rev-list", "--count", "main.." + last), "5");
  assert.equal(git("rev-list", "--count", root + ".." + last), "6");
  assert.equal(git("show", last + ":shared.txt"), "v5");
  assert.equal(git("show", last + ":target.txt"), "new target");
  assert.equal(git("show", "-s", "--format=%an %s", last), "Fixture fixture");
  assert.throws(() => rehearse(cwd, plan(prs), "preview"), /EEXIST/);
});

const moduleList = (...entries) => 'export const HOOK_MODULES = Object.freeze([\n  ' +
  entries.map(name => JSON.stringify(name) + ",").join(" ") + "\n]);\n";
test("only disjoint literal module additions are combined and each side keeps its order", () => {
  const base = moduleList("a.js", "b.js"), left = moduleList("a.js", "c.js", "b.js");
  const merged = combineModules(base, left, moduleList("x.js", "a.js", "d.js", "b.js"));
  assert.deepEqual(merged.match(/[a-z]\.js/g), ["x.js", "a.js", "c.js", "d.js", "b.js"]);
  for (const bad of [left, moduleList("b.js", "a.js", "d.js"), moduleList("b.js", "d.js"),
    moduleList("a.js", "b.js", "d.js", "d.js"), left.replace('"c.js"', "run()"), left + "// other edit\n"]) {
    assert.equal(combineModules(base, left, bad), null);
  }
});

test("a real additive list conflict replays but a content conflict writes review diffs and skips dependents", t => {
  const { cwd, git, branch } = fixture(t);
  const file = "cli/src/clients.js";
  fs.mkdirSync(path.join(cwd, "cli/src"), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), moduleList("a.js"));
  git("add", file);
  git("commit", "-qm", "module list");
  const queue = plan([branch(1, "main", file, moduleList("a.js", "b.js")),
    branch(2, "main", file, moduleList("a.js", "c.js")), branch(3, "main", "shared.txt", "ours\n"),
    branch(4, "main", "shared.txt", "theirs\n"), branch(5, "b4", "child.txt", "child\n"),
    branch(6, "main", "independent.txt", "independent\n")]);
  rehearse(cwd, queue, "out");
  assert.deepEqual(queue.order.map(r => r.check), ["replayed", "replayed", "replayed", "conflict", "waiting for predecessor", "replayed"]);
  assert.deepEqual(queue.order[1].resolvedModuleLists, [queue.order[1].head]);
  assert.match(fs.readFileSync(path.join(cwd, "out/4-queue.diff"), "utf8"), /-base\n\+ours/);
  assert.match(fs.readFileSync(path.join(cwd, "out/4-incoming.diff"), "utf8"), /-base\n\+theirs/);
  git("bundle", "unbundle", "out/queue.bundle");
  const last = queue.order.at(-1).replayedHead;
  assert.deepEqual(git("show", last + ":" + file).match(/[a-z]\.js/g), ["a.js", "b.js", "c.js"]);
  assert.equal(git("show", last + ":shared.txt"), "ours");
});

test("a rewritten stack base requires review instead of replaying an old parent as child work", t => {
  const { cwd, branch } = fixture(t);
  branch(1, "main", "old.txt", "old parent\n");
  const child = branch(2, "b1", "child.txt", "child\n");
  const replacement = branch(3, "main", "new.txt", "replacement\n");
  const queue = plan([replacement, { ...child, baseRefName: "b3", baseRefOid: replacement.headRefOid }]);
  rehearse(cwd, queue, "review");
  assert.deepEqual(queue.order.map(r => r.check), ["replayed", "review changed stack parent"]);
});

test("a failed second commit drops the first commit of the same PR from subsequent results", t => {
  const { cwd, git, branch } = fixture(t);
  const first = branch(1, "main", "shared.txt", "one\n");
  const second = branch(2, "main", "must-not-leak.txt", "local\n");
  fs.writeFileSync(path.join(cwd, "shared.txt"), "two\n");
  git("add", "shared.txt");
  git("commit", "-qm", "conflict");
  second.headRefOid = git("rev-parse", "HEAD");
  const queue = plan([first, second, branch(3, "main", "third.txt", "three\n")]);
  rehearse(cwd, queue, "replay");
  assert.deepEqual(queue.order.map(r => r.check), ["replayed", "conflict", "replayed"]);
  git("bundle", "unbundle", "replay/queue.bundle");
  const head = queue.order.at(-1).replayedHead;
  assert.equal(git("ls-tree", "--name-only", head, "--", "must-not-leak.txt"), "");
  assert.equal(git("rev-list", "--count", "main.." + head), "2");
});
