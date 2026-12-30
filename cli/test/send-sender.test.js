// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { senderOf } from "../src/cli.js";

test("memro send signs as the person only when a person runs it", () => {
  assert.equal(senderOf(undefined, {}), "user");
  assert.equal(senderOf("codex:abc", {}), "codex:abc");
});

test("an agent's message is signed with its own session, never as the user", () => {
  assert.equal(senderOf(undefined, { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "471a30ae-f6df-4e26-a175-760865e4ad6a" }), "claude-code:471a30ae");
  assert.match(senderOf(undefined, { CODEX_THREAD_ID: "019b5e8c-1c2d-7a3b-8c4d-5e6f7a8b9c0d" }), /^codex:[0-9a-f]{12}$/);
  assert.equal(senderOf("claude-code:other", { CLAUDE_CODE_SESSION_ID: "471a30ae-f6df-4e26-a175-760865e4ad6a" }), "claude-code:other");
  assert.throws(() => senderOf("user", { CODEX_THREAD_ID: "x" }), /can't send as the user/);
  assert.throws(() => senderOf(undefined, { AI_AGENT: "gemini" }), /--from <your session>/);
});
