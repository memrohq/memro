// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-creator-"));
after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10 }));
Object.assign(process.env, { HOME: home, USERPROFILE: home, MEMRO_HOME: home });
delete process.env.MEMRO_TASK_ID;
fs.mkdirSync(path.join(home, ".memro"));
fs.writeFileSync(path.join(home, ".memro", "local.json"), '{"enabled":false}');
const { recoveryNote } = await import("../src/hook.js");
const cfg = { api: "https://example.test", apiKey: "test" };
const session = "codex:lead";
const review = { id: "tsk_pending", repo: "shop", title: "Review\ncheckout\x07", worker: "claude:peer", commit: "abc123" };

test("a creator recovers pending reviews independently of assigned work, even after reading the inbox", async t => {
  const urls = [];
  const page = { tasks: [], pending_reviews: [review] };
  t.mock.method(globalThis, "fetch", async url => {
    urls.push(new URL(url));
    return { ok: true, json: async () => page };
  });
  const read = () => recoveryNote(cfg, session, { working: null });
  const note = (await read())?.hookSpecificOutput.additionalContext;
  assert.match(note, /Pending review.*shop.*Review checkout.*claude:peer.*abc123.*task show tsk_pending/);
  assert.doesNotMatch(note, /\x07|task done|task approve/);
  assert.equal(urls.length, 1);
  assert.equal(urls[0].searchParams.get("include_pending_reviews"), "1");
  assert.equal(urls[0].searchParams.get("assignee"), session);
  delete page.pending_reviews;
  assert.equal(await read(), null);
  page.tasks.push({ id: "tsk_active", state: "running", assignee: session, title: "Own change" });
  page.pending_reviews = [{ ...review, worker: session }, { ...review, id: "bad id" },
    ...Array.from({ length: 5 }, (_, i) => ({ ...review, id: "tsk_review" + i }))];
  const busy = (await read()).hookSpecificOutput.additionalContext;
  assert.match(busy, /Own change/);
  assert.equal(busy.match(/Pending review/g)?.length, 3);
  assert.doesNotMatch(busy, /tsk_pending|bad id|tsk_review3/);
});
