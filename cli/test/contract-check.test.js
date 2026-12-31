// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { encodePlan, planPrompt } from "../src/plan.js";
import { taskOverlapCommand } from "../src/cli.js";

const cards = "python/tests/test_anki_export.py";
const name = "web/tests/ankiDownloadName.test.cjs";
const claim = (session_id, file) => ({
  session_id, resource: "plans/r/" + session_id, intent: encodePlan({ paths: [file] }),
});
const alice = claim("codex:a", cards);
const bob = claim("codex:b", name);
const prompt = (claims, paths = [cards], session = "codex:a") =>
  planPrompt({ repoID: "r", repo: "app", session, paths, claims });

test("disjoint Python and Node plans agree on one owner and one artifact", () => {
  for (const text of [prompt([alice, bob]), prompt([bob, alice], [name], "codex:b")]) {
    assert.match(text, /shared contract check/i);
    assert.match(text, /owner.*codex:a/i);
    assert.match(text, /filename.*contents.*same/i);
    assert.doesNotMatch(text, /overlap|go first|work on another/i);
  }
  const third = claim("codex:c", "client/anki_filename.ts");
  assert.equal(prompt([third, bob]), prompt([bob, third]));
  assert.equal(prompt([third, bob]).match(/shared contract check/gi).length, 1);
});

test("skip self, other repos, expired plans, generic filenames and direct conflicts", () => {
  for (const other of [
    claim("codex:a", name), { ...bob, resource: "plans/other/b" },
    { ...bob, expires_at: "2000-01-01" }, { ...bob, released_at: "2000-01-01" },
    { ...bob, session_id: "peer\nunsafe" }, claim("codex:b", "test_invoice_download.js"),
    claim("codex:b", "tests/anki_export.rb"),
  ]) assert.equal(prompt([other]), "");
  assert.equal(prompt([claim("codex:b", "test_download.test.ts")], ["test_export.test.py"]), "");
  const conflict = prompt([bob], [cards, "web"]);
  assert.match(conflict, /overlapping/);
  assert.doesNotMatch(conflict, /shared contract/i);
});

const running = {
  id: "tsk_1", state: "running", repo: "app", paths: ["server/check.py"],
  title: "Verify exported invoice contents",
  attempt: { worker: { session: "codex:a" }, lease_expires_at: "2099-01-01T00:00:00Z" },
};

async function task(verb, tasks) {
  const output = [], calls = [];
  const args = [verb, "Preserve the invoice download filename", "--repo", "app", "--paths", "web/name.ts"];
  if (verb === "new") args.push("--brief", "Keep Unicode titles");
  await taskOverlapCommand(args, {
    api: "https://memro.test", key: "fixture", session: "codex:b", out: line => output.push(line),
    fetchImpl: async (url, init) => {
      calls.push(init.method || "GET");
      return Response.json(init.method === "POST" ? { id: "tsk_2", overlaps: [] } : { tasks });
    },
  });
  assert.deepEqual(calls, ["GET", "POST"]);
  return output.join("\n");
}

test("task check and new reuse the existing snapshot without blocking creation", async () => {
  for (const verb of ["check", "new"]) {
    const text = await task(verb, [running]);
    assert.match(text, /invoice.*shared contract check/i);
    assert.match(text, /owner.*codex:a/i);
    if (verb === "new") assert.match(text, /Created task tsk_2/);
  }
});

test("a worker without a valid lease expiry cannot own the shared check", async () => {
  for (const lease_expires_at of [undefined, "invalid"]) {
    const peer = { ...running, attempt: { ...running.attempt, lease_expires_at } };
    assert.equal(await task("check", [peer]), "No overlapping work found.");
  }
});

test("inactive tasks, expired workers, other repos and our own work stay quiet", async () => {
  const text = await task("check", [
    { ...running, state: "completed" }, { ...running, repo: "other" },
    { ...running, attempt: { ...running.attempt, lease_expires_at: "2000-01-01" } },
    { ...running, attempt: { ...running.attempt, worker: { session: "codex:b" } } },
    { ...running, paths: ["web"] },
  ]);
  assert.equal(text, "No overlapping work found.");
});

test("keep unrelated files separate and ignore ended sessions and conflicting scopes", () => {
  assert.equal(prompt([claim("codex:b", "avatar_download.js")], ["invoice_export.py", "avatar.css"]), "");
  assert.equal(prompt([{ ...bob, repo_id: "other" }]), "");
  const ended = { resource: "agents/codex:b", session_id: "codex:b", status: { state: "finished" } };
  assert.equal(prompt([bob, ended]), "");
  assert.equal(prompt([ended, bob]), "");
});

test("a plan can pair with a live task card scoped to the same repository", () => {
  const status = { task: "Restore the profile", state: "working", changed_files: [{ path: "app/client/handler.ts" }] };
  const card = { resource: "agents/codex:b", repo_id: "r", session_id: "codex:b", status };
  assert.match(prompt([card], ["saveProfile.go"]), /read back the same record/);
  assert.equal(prompt([{ ...card, repo_id: "another" }], ["saveProfile.go"]), "");
});

test("manual plan IDs identify the agent by branch, even with reversed roles", () => {
  const peer = { ...claim("plan:other", "receipt_decoder.ts"), intent: encodePlan({ paths: ["receipt_decoder.ts"], branch: "feature/receipt" }) };
  const note = prompt([peer], ["receipt_encoder.rs"], "plan:ours");
  assert.match(note, /suggested owner the agent on feature\/receipt/);
  assert.match(note, /round-trip the same record/);
  assert.doesNotMatch(note, /memro send|plan:other/);
});
