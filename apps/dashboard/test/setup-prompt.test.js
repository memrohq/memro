// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { setupPrompt } from "../src/lib/setup-prompt.js";

test("the copyable prompt carries no account data, keys or pairing links", () => {
  const prompt = setupPrompt();
  assert.match(prompt, /npx memro-cli@latest connect in my terminal/);
  assert.match(prompt, /Choose Memro Cloud/);
  assert.match(prompt, /Wait for my answer.*save just that answer.*separate recall/);
  assert.match(prompt, /Never ask me to paste credentials/);
  assert.doesNotMatch(prompt, /memro_sk_|Bearer |--key|user_code|https?:|@[^ ]+\./i);
  assert.throws(() => setupPrompt(" --key private"));
  assert.throws(() => setupPrompt(" --local\nother"));
});

test("only known dashboard environments can change the connection command", () => {
  for (const flag of [" --local", " --staging"]) {
    const prompt = setupPrompt(flag);
    assert.ok(prompt.includes("npx memro-cli@latest connect" + flag));
    assert.doesNotMatch(prompt, /Choose Memro Cloud/);
  }
});
