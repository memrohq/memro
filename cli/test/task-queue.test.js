// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "../src/child.js";
import { renderQueue } from "../src/board.js";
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
  for (const args of [[], ["--repo", "../other"], ["--repo", repo, "--merge"], ["--repo", repo, "--target"], ["--repo", repo, "--check", "--replay", "out"], ["--repo", repo, "--target", "../main"],
    ["--repo", repo, "--after-merge", "1"], ["--repo", repo, "--replay", "out", "--after-merge", "1.5"]]) {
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

const image = "sha256:" + "a".repeat(64);

function containerProbe(inspectTree) {
  const events = [], roots = [];
  let outcome;
  const spawn = (bin, args, opts) => {
    assert.equal(bin, "docker");
    assert.deepEqual(Object.keys(opts.env).filter(key => /TOKEN|KEY|PASSWORD|GH_|MEMRO|PROXY|DOCKER_HOST/i.test(key)), []);
    assert.equal(opts.env.HOME, opts.cwd);
    assert.equal(opts.env.DOCKER_CONFIG, opts.cwd);
    events.push(args[0]);
    switch (args[0]) {
      case "create": {
        assert.equal(args.at(-1), image);
        for (const flag of ["--network=none", "--cap-drop=ALL", "--user=65534:65534", "--pull=never", "--read-only",
          "--log-driver=none", "--security-opt=no-new-privileges"]) assert.ok(args.includes(flag), flag);
        const src = path.join(opts.cwd, "src");
        assert.deepEqual(args.filter(arg => arg.startsWith("type=bind")), ["type=bind,source=" + src + ",target=/src,readonly"]);
        assert.equal(fs.existsSync(path.join(src, ".git")), false);
        roots.push(src);
        outcome = inspectTree(src);
        return { status: 0, stdout: "b".repeat(64) + "\n" };
      }
      case "start":
        assert.equal(opts.stdio, "ignore");
        return outcome === "timeout" ? { error: { code: "ETIMEDOUT" } } : { status: 0 };
      case "inspect": return { status: 0, stdout: outcome };
      case "rm": return { status: 0 };
      default: throw new Error("Unexpected command " + args[0]);
    }
  };
  return { spawn, events, roots };
}

test("candidate verification excludes failures and dependents and never mounts the source or host secrets", t => {
  const { cwd, git, branch } = fixture(t);
  const queue = plan([branch(1, "main", "bad.txt", "bad\n"), branch(2, "b1", "child.txt", "child\n"),
    branch(3, "main", "good.txt", "good\n")]);
  fs.writeFileSync(path.join(cwd, "untracked.txt"), "private");
  const probe = containerProbe(src => {
    assert.equal(fs.existsSync(path.join(src, "untracked.txt")), false);
    if (fs.existsSync(path.join(src, "bad.txt"))) return "exited 2 false";
    assert.equal(fs.readFileSync(path.join(src, "good.txt"), "utf8"), "good\n");
    return "exited 0 false";
  });
  rehearse(cwd, queue, "tested", { image, spawn: probe.spawn });
  assert.deepEqual(queue.order.map(r => r.check), ["verification failed", "waiting for predecessor", "replayed"]);
  assert.equal(queue.verification, "incomplete");
  assert.equal(queue.order[0].tests.exitCode, 2);
  assert.equal(queue.order[2].testsRequired, false);
  assert.equal(queue.order[2].replayedOnto, git("rev-parse", "main"));
  assert.equal(git("bundle", "list-heads", "tested/queue.bundle"), queue.order[2].replayedHead + " refs/heads/memro/queue/3");
  assert.deepEqual(probe.events, ["create", "start", "inspect", "rm", "create", "start", "inspect", "rm"]);
  assert.ok(probe.roots.every(dir => !fs.existsSync(dir)));
});

test("verify the post-resolution tree, including every module from both branches", t => {
  const { cwd, git, branch } = fixture(t);
  const file = "cli/src/clients.js";
  fs.mkdirSync(path.join(cwd, "cli/src"), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), moduleList("a.js"));
  git("add", file);
  git("commit", "-qm", "base");
  const queue = plan([branch(1, "main", file, moduleList("a.js", "b.js")),
    branch(2, "main", file, moduleList("a.js", "c.js"))]);
  const seen = [];
  const probe = containerProbe(src => {
    seen.push(fs.readFileSync(path.join(src, file), "utf8").match(/[a-z]\.js/g));
    return "exited 0 false";
  });
  rehearse(cwd, queue, "verified", { image, spawn: probe.spawn });
  assert.deepEqual(seen, [["a.js", "b.js"], ["a.js", "b.js", "c.js"]]);
  assert.equal(queue.verification, "passed");
  assert.equal(queue.verifyImage, image);
  assert.equal(queue.advisory, true);
  assert.equal(queue.order[1].resolvedModuleLists.length, 1);
});

test("verification fails closed on a timeout, OOM or missing container status", t => {
  const { cwd, branch } = fixture(t);
  const pr = branch(1, "main", "added.txt", "file\n");
  for (const [i, outcome] of ["timeout", "exited 0 true", "running 0 false"].entries()) {
    const probe = containerProbe(() => outcome);
    const queue = plan([pr]);
    const run = () => rehearse(cwd, queue, "candidate-" + i, { image, spawn: probe.spawn });
    if (i === 2) assert.throws(run, /confirm/);
    else run();
    assert.equal(queue.verification, "incomplete");
    assert.equal(probe.events.at(-1), "rm");
    assert.ok(!fs.existsSync(path.join(cwd, "candidate-" + i, "queue.bundle")));
  }
});

test("a mutable image tag or verification without replay is rejected before any API call", async () => {
  let called = false;
  for (const args of [["--verify-image", image], ["--replay", "out", "--verify-image", "org/image:latest"]]) {
    await assert.rejects(taskCommand(["queue", "--repo", repo, ...args], {
      api: "https://memro.test", key: "fixture", fetchImpl: () => { called = true; },
    }), /Usage/);
  }
  assert.equal(called, false);
});

// Build an offline scratch image with one static test binary. No registry,
// privileged container, Docker socket mount or project-supplied Dockerfile.
test("Linux Docker verifies a five-PR stack, excludes a failing candidate and leaves no container", {
  skip: process.platform !== "linux" || !(process.env.GITHUB_ACTIONS === "true" || process.env.MEMRO_TEST_QUEUE_DOCKER === "1"),
}, async t => {
  const { cwd, git, branch } = fixture(t);
  const tool = (bin, ...args) => execFileSync(bin, args, { cwd, encoding: "utf8", timeout: 30000 }).trim();
  fs.writeFileSync(path.join(cwd, "verify.c"), `
    #include <stdio.h>
    #include <stdlib.h>
    #include <unistd.h>
    #include <net/if.h>
    int main(void) {
      if (getuid() != 65534 || getenv("GH_TOKEN") || getenv("MEMRO_API_KEY")) return 10;
      if (if_nametoindex("eth0") || !access("/var/run/docker.sock", F_OK)) return 11;
      if (!access(".git", F_OK) || !access("verify.c", F_OK) || !access("untracked", F_OK)) return 12;
      if (fopen("shared.txt", "w") || fopen("/write-here", "w")) return 13;
      if (!fopen("/tmp/result", "w")) return 14;
      FILE *file = fopen("shared.txt", "r");
      if (!file) return 15;
      int version = fgetc(file);
      return (version >= '1' && version <= '5') ? 0 : 23;
    }
  `);
  tool("cc", "-static", "-o", "check", "verify.c");
  tool("tar", "-cf", "image.tar", "check");
  const localImage = tool("docker", "image", "import", "--change", 'ENTRYPOINT ["/check"]', "image.tar");
  assert.match(localImage, /^sha256:[a-f0-9]{64}$/);
  t.after(() => execFileSync("docker", ["image", "rm", localImage], { timeout: 30000 }));
  const prs = [];
  for (let n = 1; n <= 6; n++) prs.push(branch(n, n === 1 ? "main" : "b" + (n - 1), "shared.txt", n + "\n"));
  fs.writeFileSync(path.join(cwd, "untracked"), "private");
  const { args } = parseArgs(["task", "queue", "--repo", repo, "--replay", "out", "--verify-image", localImage]);
  const queue = await taskCommand(args, { api: "https://memro.test", key: "fixture", cwd,
    readPRs: () => ({ prs, targetTip: git("rev-parse", "main") }), out: () => {},
    fetchImpl: async () => Response.json({ tasks: [], claims: [] }) });
  assert.deepEqual(queue.order.map(r => r.tests.exitCode), [0, 0, 0, 0, 0, 23]);
  assert.equal(queue.verification, "incomplete");
  assert.equal(git("bundle", "list-heads", "out/queue.bundle").split("\n").length, 5);
  assert.equal(tool("docker", "ps", "-aq", "--filter", "ancestor=" + localImage), "");
});

test("the board explains queue order and review holds without accepting execution flags", async () => {
  const opts = parseArgs(["board", "--queue", repo, "--target", "main", "--task-repo", "shop"]);
  assert.deepEqual(opts.args, ["--repo", repo, "--target", "main", "--task-repo", "shop"]);
  assert.deepEqual(parseArgs(["board"]).args, []);
  for (const flag of ["--verify-image", "--check", "--replay", "--merge"]) {
    assert.throws(() => parseArgs(["board", "--queue", repo, flag]), /Unexpected/);
  }
  const symbol = { name: "quote", file: "price.ts" };
  const leases = [
    { resource: "agents/left", status: { branch: "b1", used_symbols: [symbol] } },
    { resource: "agents/right", status: { branch: "b2", changed_symbols: [{ ...symbol, contract_changed: true }] } },
  ];
  const snapshot = plan([pr(1, "main", "billing"), { ...pr(2, "main", "billing"), isDraft: true },
    pr(3, "b1"), pr(4, "other\x1b[31m\nmemro_sk_private"), pr(5, "b4")], [], leases);
  const view = renderQueue({ ...snapshot, liveSignals: "unavailable", targetTip: "a".repeat(40) });
  assert.match(view, /1\. #2 \(draft\).*contract used by #1/);
  assert.match(view, /2\. #1 .*uses contracts from #2.*shares files with #2/);
  assert.match(view, /3\. #3 .*after #1/);
  assert.match(view, /Needs review\n#4 .*Unresolved base/);
  assert.match(view, /#5 .*waiting for #4/);
  assert.match(view, /reports · unavailable/);
  assert.doesNotMatch(view, /\x1b|memro_sk_private/);
});

function landedFixture(t) {
  const { cwd, git, branch, root } = fixture(t);
  const parent = branch(1, "main", "shared.txt", "parent\n");
  const child = branch(2, "b1", "shared.txt", "child\n");
  const grandchild = branch(3, "b2", "shared.txt", "grandchild\n");
  // A squash has the same content as the parent but a different commit ID.
  const squash = git("commit-tree", "b1^{tree}", "-p", root, "-m", "landed parent");
  const targetTip = git("commit-tree", "b1^{tree}", "-p", squash, "-m", "later update");
  const merged = { ...parent, state: "MERGED", mergeCommit: { oid: squash } };
  const refresh = (output, overrides = {}) => taskCommand(["queue", "--repo", repo, "--after-merge", "1", "--replay", output], {
    cwd, api: "https://memro.test", key: "fixture", out: () => {},
    readPRs: (repository, target, number) => {
      assert.deepEqual([repository, target, number], [repo, "main", 1]);
      return { prs: [child, grandchild], targetTip, merged, ...overrides };
    },
    fetchImpl: async () => Response.json({ tasks: [task(2, ["pr:acme/shop#1"])], claims: [] }),
  });
  return { cwd, git, parent, child, grandchild, merged, targetTip, refresh };
}

test("after a squash replay only the child commits, including when GitHub already retargeted the child", async t => {
  const { cwd, git, parent, child, grandchild, targetTip, refresh } = landedFixture(t);
  const refs = git("show-ref");
  for (const retargeted of [false, true]) {
    const dir = retargeted ? "already-retargeted" : "direct-child";
    const direct = retargeted ? { ...child, baseRefName: "main", baseRefOid: targetTip } : child;
    const queue = await refresh(dir, { prs: [grandchild, direct] });
    assert.deepEqual(numbers(queue.order), [2, 3]);
    const [a, b] = queue.order;
    assert.equal(a.base, "main");
    assert.equal(a.retargetFrom, retargeted ? undefined : "b1");
    assert.equal(a.replayedOnto, targetTip);
    assert.equal(b.base, "b2");
    assert.deepEqual(b.after, [2]);
    assert.equal(b.replayedOnto, a.replayedHead);
    assert.deepEqual(queue.order.map(r => r.commits), [1, 1]);
    assert.equal(queue.landed.head, parent.headRefOid);
    assert.equal(queue.advisory, true);
    git("bundle", "unbundle", dir + "/queue.bundle");
    assert.equal(git("rev-list", "--count", targetTip + ".." + b.replayedHead), "2");
    assert.equal(git("show", b.replayedHead + ":shared.txt"), "grandchild");
    assert.equal(git("show-ref"), refs);
    assert.ok(fs.existsSync(path.join(cwd, dir, "queue.json")));
  }
});

test("after-merge refuses an unmerged, foreign, wrong-target or absent landing", async t => {
  const { cwd, merged, refresh } = landedFixture(t);
  for (const change of [{ state: "OPEN" }, { number: 99 }, { isCrossRepository: true },
    { baseRefName: "release" }, { mergeCommit: null }, { headRefOid: "-h" }]) {
    await assert.rejects(refresh("out", { merged: { ...merged, ...change } }), /merged|landing/i);
  }
  await assert.rejects(refresh("out", { targetTip: merged.baseRefOid }), /target.*contain|landing/i);
  assert.equal(fs.existsSync(path.join(cwd, "out")), false);
});

test("after-merge keeps moved children and reused parent branches in review", async t => {
  const { child, grandchild, parent, refresh } = landedFixture(t);
  const moved = await refresh("moved", { prs: [{ ...child, baseRefOid: parent.baseRefOid }, grandchild] });
  assert.deepEqual(numbers(moved.review), [2, 3]);
  const reused = await refresh("reused", { prs: [{ ...parent, number: 9 }, child, grandchild] });
  assert.deepEqual(numbers(reused.review), [2, 3]);
});
