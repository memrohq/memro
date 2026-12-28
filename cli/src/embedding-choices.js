// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Discovery is metadata-only. Never pull a model, load weights, or send
// a sample memory to decide whether a provider should be suggested.
const origin = "http://127.0.0.1:11434";
const localModel = /^(?:nomic-embed-text|mxbai-embed-large|all-minilm|bge-m3|embeddinggemma|qwen3-embedding)(?::[a-zA-Z0-9._-]+)?$/;

async function installedModel(fetchImpl, preferredModel) {
  const signal = AbortSignal.timeout(1000);
  async function metadata(path, body) {
    const response = await fetchImpl(origin + path, {
      signal, redirect: "error",
      ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (!response.ok) return null;
    return response.json();
  }
  try {
    const tags = await metadata("/api/tags");
    if (!Array.isArray(tags?.models)) return null;
    const candidates = tags.models.filter(m => typeof m?.name === "string" && localModel.test(m.name)
      && (!preferredModel || m.name === preferredModel)
      && !/cloud/i.test(m.name) && !m.remote_host && !m.remote_model);
    for (const { name } of candidates.slice(0, 5)) {
      const info = await metadata("/api/show", { model: name });
      if (info && !info.remote_host && !info.remote_model &&
          Array.isArray(info.capabilities) && info.capabilities.includes("embedding")) return name;
    }
  } catch {
    // Offline, older Ollama builds and timeouts leave the other choices available.
  }
  return null;
}

export async function discoverEmbeddings({ fetchImpl = fetch, env = process.env, preferredModel } = {}) {
  const ollamaModel = await installedModel(fetchImpl, preferredModel);
  return {
    ollamaModel,
    suggestion: ollamaModel ? "ollama" : "local",
    openaiKey: Boolean(env.OPENAI_API_KEY?.trim()),
    voyageKey: Boolean(env.VOYAGE_API_KEY?.trim()),
  };
}

export function formatChoices({ ollamaModel, suggestion, openaiKey, voyageKey }) {
  const key = present => present ? "key detected" : "key required";
  return [
    "Embedding options for the local server",
    "  local     Small local model, download required on first use",
    "  ollama    " + (ollamaModel || "No supported local embedding model detected"),
    "  openai    " + key(openaiKey) + ", text leaves this computer for OpenAI",
    "  voyage    " + key(voyageKey) + ", text leaves this computer for Voyage AI",
    "  keywords  No model or download required",
    "Suggested option: " + suggestion + ". Nothing was changed.",
  ].join("\n");
}

export async function embeddings(args) {
  if (args.length !== 1 || args[0] !== "list") throw new Error("Usage: memro embeddings list");
  console.log(formatChoices(await discoverEmbeddings()));
}
