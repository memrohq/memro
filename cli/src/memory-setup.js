// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { discoverEmbeddings, embeddingItems } from "./embedding-choices.js";
import { downloadBytes, localModel } from "./light-model.js";
import { sqliteAvailable } from "./light-store.js";
import { localServerOption } from "./local-stack.js";

const providerName = choice => choice === "openai" ? "OpenAI" : choice === "voyage" ? "Voyage AI" : null;

// Collect choices only. Do not write a config, pull weights or start services
// until the user finishes tool selection.
export async function chooseMemorySetup({ where, choose, server = localServerOption, discover = discoverEmbeddings,
  sqlite = sqliteAvailable, previous, backToken = Symbol("back"), info = () => {} }) {
  if (where === "cloud") {
    return { storage: "cloud", embeddings: "managed", disclosure: "Memories and searches go to Memro Cloud." };
  }
  if (where !== "local") throw Error("Choose local or cloud storage.");
  const option = server();
  const light = { value: "light", label: "Simple: saved on this computer, nothing to install" };
  const docker = { value: "docker", label: "Full server: needs Docker",
    hint: option.saved ? "Reuse existing data and " + (providerName(option.saved) || option.saved) + " search" :
      "PostgreSQL and optional model search" };
  const choices = option.active ? [docker] : !option.available ? [light]
    : option.saved ? [docker, light] : [light, docker];
  const fixed = choices.length === 1;
  let found;
  let storage = previous?.storage, embeddings = previous?.embeddings;
  // Returning from Tools resumes the last question. A saved server model
  // is fixed until a rebuild, so only its storage question was shown.
  let resume = choices.some(i => i.value === storage)
    && !(storage === "docker" && option.saved) && !(storage === "light" && !sqlite());
  if (fixed) {
    storage = choices[0].value;
    if (!resume) info(storage === "docker" ? "Memories stay on your local server."
      : ["Memories stay in a file on this computer.", option.reason].filter(Boolean).join(" "));
  }
  for (;;) {
    if (!fixed && !resume) {
      storage = await choose(choices, { title: "Where should your memories live?",
        defaultIndex: Math.max(0, choices.findIndex(i => i.value === storage)) });
      if (!storage || storage === backToken) return storage;
    }
    resume = false;
    if (!choices.some(i => i.value === storage)) throw Error("Local server unavailable.");
    if (storage === "docker" && option.saved) {
      embeddings = option.saved;
      break;
    }
    let available;
    if (storage === "light" && !sqlite()) {
      info("Memro will search by keyword. Update Node to 22.13 or later to search by meaning.");
      embeddings = "keywords";
      break;
    } else {
      found = await discover();
      available = embeddingItems(found);
      if (storage === "light") {
        available = [
          { value: "local", label: "By meaning, on this computer (recommended)",
            hint: "Download " + (downloadBytes / 1e6).toFixed(1) + " MB once · BGE from Hugging Face + ONNX WASM from jsDelivr" },
          ...(found.ollamaModel && found.ollamaDigest
            ? [{ value: "ollama", label: "By meaning with Ollama", hint: found.ollamaModel }] : []),
          ...available.filter(i => providerName(i.value)).map(i => ({
            value: i.value, label: "By meaning with my " + i.label + " key",
            hint: "Sends existing and new memories and searches to " + i.label + ". API charges may apply.",
          })),
          { value: "keywords", label: "Keywords only", hint: "No download or account" },
        ];
      }
      const missing = [!found.openaiKey && "OPENAI_API_KEY", !found.voyageKey && "VOYAGE_API_KEY"].filter(Boolean);
      if (storage === "docker" && missing.length) info("To use your own API key, set " + missing.join(" or ") + " before connect.");
    }
    const choice = await choose(available, { title: "How should Memro search memories?", ...(!fixed && { back: true }),
      defaultIndex: Math.max(0, available.findIndex(i => i.value === embeddings)) });
    if (!choice) return null;
    if (choice === backToken) {
      if (fixed) return backToken;
      continue;
    }
    if (!available.some(item => item.value === choice)) throw Error("Unavailable search option.");
    embeddings = choice;
    break;
  }
  if (storage === "light") {
    const provider = providerName(embeddings);
    const config = { provider: embeddings, ...(embeddings === "ollama" && { model: found.ollamaModel, digest: found.ollamaDigest }) };
    return { storage, embeddings, config, disclosure: provider
      ? "All existing and new memories and searches go to " + provider + " for embeddings. API charges may apply."
      : "Memories and searches stay on this computer." + (embeddings === "local" ? " Model: " + localModel().model + "." : "") };
  }
  const provider = providerName(embeddings);
  const disclosure = provider
    ? "Stored locally. Memory and query text goes to " + provider + " when enabled. API charges may apply."
    : "Memories and searches stay on this computer.";
  return { storage, embeddings, disclosure };
}
