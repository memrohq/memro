// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { selectModel, modelEnvironment, verifyWeights } from "../src/local-model.js";
import { parseArgs } from "../src/cli.js";

test("model selection requires explicit consent to download or send text", async () => {
  const env = { OPENAI_API_KEY: "secret", VOYAGE_API_KEY: "secret" };
  const discover = async () => ({ ollamaModel: null, openaiKey: true, voyageKey: true });
  assert.equal((await selectModel({ env, discover })).choice, "keywords");
  assert.equal((await selectModel({ env, discover, choice: "local" })).choice, "local");
  assert.equal((await selectModel({ env, discover, choice: "openai" })).choice, "openai");
  assert.equal((await selectModel({ env, discover, choice: "voyage" })).choice, "voyage");
  await assert.rejects(selectModel({ env, discover, choice: "unknown" }), /Unknown/);
  assert.equal(parseArgs(["local", "up", "--embeddings", "keywords"]).embeddings, "keywords");
});

test("Ollama discovery wins over ambient API keys and uses only the local host bridge", async () => {
  const discover = async () => ({ ollamaModel: "nomic-embed-text:latest", openaiKey: true });
  const selected = await selectModel({ discover });
  assert.equal(selected.choice, "ollama");
  assert.equal(modelEnvironment(selected, {}).EMBEDDING_BASE_URL, "http://host.docker.internal:11434");
  assert.equal(modelEnvironment(selected, {}).EMBEDDING_MODEL, "nomic-embed-text:latest");
  assert.equal((await selectModel({ discover, choice: "keywords" })).choice, "keywords");
});

test("API settings reference only the chosen key and fall back when missing", () => {
  for (const [choice, name] of [["openai","OPENAI_API_KEY"], ["voyage","VOYAGE_API_KEY"]]) {
    assert.equal(modelEnvironment({ choice }, {})[name], "");
    const config = modelEnvironment({ choice }, { [name]: "secret" });
    assert.equal(config[name], "$" + "{" + name + "}");
    assert.ok(!JSON.stringify(config).includes("secret"));
  }
});

test("downloaded model must match the pinned file", () => {
  assert.throws(() => verifyWeights(Buffer.from("invalid model")), /checksum/);
});
