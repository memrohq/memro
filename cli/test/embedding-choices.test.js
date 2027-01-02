// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverEmbeddings, formatChoices } from "../src/embedding-choices.js";

function ollama(models, details = {}) {
  return async (url, opts) => {
    assert.equal(opts.redirect, "error");
    assert.equal(new URL(url).origin, "http://127.0.0.1:11434");
    assert.ok(opts.signal);
    if (url.endsWith("/api/tags")) return Response.json({ models });
    assert.ok(url.endsWith("/api/show"));
    assert.equal(opts.method, "POST");
    assert.deepEqual(JSON.parse(opts.body), { model: "nomic-embed-text:latest" });
    return Response.json({ capabilities: ["embedding"], ...details });
  };
}

test("list discovers installed local embeddings without sending a query or loading a model", async () => {
  const result = await discoverEmbeddings({ fetchImpl: ollama([
    { name: "llama3:latest" }, { name: "nomic-embed-text:latest" },
  ]), env: {} });
  assert.equal(result.suggestion, "ollama");
  assert.equal(result.ollamaModel, "nomic-embed-text:latest");
  assert.match(formatChoices(result), /nomic-embed-text:latest/);
});

test("remote, chat-only and malformed models are never suggested", async () => {
  for (const fetchImpl of [
    ollama([{ name: "nomic-embed-text:cloud" }]),
    ollama([{ name: "nomic-embed-text:latest", remote_host: "cloud" }]),
    ollama([{ name: "nomic-embed-text:latest" }], { remote_model: "cloud" }),
    ollama([{ name: "nomic-embed-text:latest" }], { capabilities: ["completion"] }),
    ollama([{ name: "nomic-embed-text:latest\nBAD" }]),
    ollama(null),
    async () => { throw new Error("offline"); },
    async () => new Response("unavailable", { status: 503 }),
  ]) {
    const result = await discoverEmbeddings({ fetchImpl, env: {} });
    assert.equal(result.ollamaModel, null);
    assert.equal(result.suggestion, "local");
    assert.match(formatChoices(result), /download/i);
  }
});

test("ambient cloud keys are never printed or silently selected", async () => {
  const env = { OPENAI_API_KEY: "secret-openai", VOYAGE_API_KEY: "secret-voyage" };
  const result = await discoverEmbeddings({ fetchImpl: ollama([]), env });
  assert.equal(result.suggestion, "local");
  const text = formatChoices(result);
  assert.doesNotMatch(JSON.stringify(result) + text, /secret-/);
  for (const name of ["openai", "voyage"]) assert.match(text, new RegExp(name + ".*key detected.*leaves", "i"));
  assert.match(text, /keywords.*no model/i);
});

test("CLI accepts embeddings list and rejects unknown actions before probing", async () => {
  const { main, parseArgs } = await import("../src/cli.js");
  assert.deepEqual(parseArgs(["embeddings", "list"]).args, ["list"]);
  await assert.rejects(main(["embeddings", "oops"]), /Usage: (?:memro|npx memro-cli) embeddings list/);
});

test("Light accepts a named model only and rejects unknown downloads", async () => {
  const { main, parseArgs } = await import("../src/cli.js");
  const args = ["embeddings", "use", "local", "--model", "bge-small-en-v1.5", "--yes"];
  assert.deepEqual(parseArgs(args).args, args.slice(1, -1));
  await assert.rejects(main(["embeddings", "use", "local"]), /Usage/);
  await assert.rejects(main(["embeddings", "use", "local", "--model", "https:\/\/example.invalid"]), /Unknown local model/);
});
