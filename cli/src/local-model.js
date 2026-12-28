// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { discoverEmbeddings } from "./embedding-choices.js";

const weights = "bge-small-en-v1.5-q8_0.gguf";
const url = "https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf/resolve/d32f8c040ea3b516330eeb75b72bcc2d3a780ab7/" + weights;
const digest = "ec38e8da142596baa913124ae50550de284b6916bf59577ef2f0cb9660c2f514";
const bytes = 36806944;
const localName = "bge-small-en-v1.5-q8_0";

export async function selectModel({ choice, env = process.env, discover = discoverEmbeddings, choose, preferredModel } = {}) {
  if (!choice || choice === "ollama") {
    const found = await discover({ env, preferredModel });
    if (!choice && choose) {
      const items = [
        ...(found.ollamaModel ? [{ value: "ollama", label: "Ollama on this computer", hint: found.ollamaModel }] : []),
        { value: "local", label: "Download a small local model", hint: "BGE Q8 plus a CPU runtime" },
        { value: "keywords", label: "Keywords only", hint: "no model download" },
        ...(found.openaiKey ? [{ value: "openai", label: "OpenAI", hint: "text leaves this machine and API charges apply" }] : []),
        ...(found.voyageKey ? [{ value: "voyage", label: "Voyage AI", hint: "text leaves this machine and API charges apply" }] : []),
      ];
      choice = await choose(items, { title: "How should Memro search memories?" });
      if (!choice) throw Error("Local setup cancelled.");
    }
    choice ||= found.ollamaModel ? "ollama" : "keywords";
    if (choice === "ollama") return { choice, model: found.ollamaModel };
  }
  if (!["local", "openai", "voyage", "keywords"].includes(choice)) throw Error("Unknown embedding choice.");
  return { choice };
}

export function modelEnvironment(selection, env) {
  const keys = { OPENAI_API_KEY: "", VOYAGE_API_KEY: "" };
  const { choice, model } = selection;
  if (choice === "local" || (choice === "ollama" && model)) {
    return { ...keys, OPENAI_API_KEY: "local-only", EMBEDDING_PROVIDER: "openai",
      EMBEDDING_MODEL: choice === "local" ? localName : model,
      EMBEDDING_BASE_URL: choice === "local" ? "http://embedder:8080" : "http://host.docker.internal:11434" };
  }
  if (choice === "openai" || choice === "voyage") {
    const key = choice === "openai" ? "OPENAI_API_KEY" : "VOYAGE_API_KEY";
    if (env[key]?.trim()) return { ...keys, EMBEDDING_PROVIDER: choice, [key]: "$" + "{" + key + "}" };
  }
  return keys;
}

export function verifyWeights(data) {
  if (data.length !== bytes || createHash("sha256").update(data).digest("hex") !== digest) {
    throw Error("Embedding model checksum mismatch.");
  }
}

export async function ensureWeights(dir) {
  const file = path.join(dir, weights);
  if (fs.existsSync(file)) {
    verifyWeights(fs.readFileSync(file));
    return;
  }
  const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw Error("Model download failed.");
  const data = Buffer.alloc(bytes);
  let at = 0;
  for await (const chunk of res.body) {
    if (at + chunk.length > bytes) throw Error("Unexpected model size.");
    data.set(chunk, at);
    at += chunk.length;
  }
  verifyWeights(data.subarray(0, at));
  fs.writeFileSync(file + ".part", data, { mode: 0o644 });
  fs.renameSync(file + ".part", file);
}

export function modelService() {
  return {
    image: "ghcr.io/ggml-org/llama.cpp:server-b9002@sha256:5434b848e8519a452826b80884a064febbc53abad336df2ad13e4aeba7607e6d",
    volumes: ["./" + weights + ":/model.gguf:ro"],
    command: ["-m", "/model.gguf", "--alias", localName, "--embeddings", "--pooling", "cls",
      "--host", "0.0.0.0", "--port", "8080", "--threads", "2"],
    healthcheck: { test: ["CMD", "curl", "-f", "http://127.0.0.1:8080/health"], interval: "2s", retries: 30 },
    networks: ["models"],
  };
}
