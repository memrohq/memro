// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { discoverEmbeddings, embeddingItems } from "./embedding-choices.js";
import { localServerOption } from "./local-stack.js";

const providerName = choice => choice === "openai" ? "OpenAI" : choice === "voyage" ? "Voyage AI" : null;

// Collect choices only. Do not write a config, pull weights or start services
// until the user finishes tool selection.
export async function chooseMemorySetup({ where, choose, server = localServerOption, discover = discoverEmbeddings }) {
  if (where === "cloud") {
    return { storage: "cloud", embeddings: "managed", disclosure: "Memories and searches go to Memro Cloud." };
  }
  if (where !== "local") throw Error("Choose local or cloud storage.");
  const option = server();
  const light = { value: "light", label: "Light · local file",
    hint: "Keyword search, no install." + (option.available ? "" : " " + option.reason) };
  const docker = { value: "docker", label: "Full local server · Docker",
    hint: option.saved ? "Reuse existing data and " + (providerName(option.saved) || option.saved) + " search" :
      "PostgreSQL and optional model search" };
  const choices = option.active ? [docker] : !option.available ? [light]
    : option.saved ? [docker, light] : [light, docker];
  const storage = await choose(choices,
    { title: "Where should your memories live?" });
  if (!storage) return null;
  if (storage === "light") {
    return { storage, embeddings: "keywords", disclosure: "Memories and keyword searches stay on this computer." };
  }
  if (storage !== "docker" || !option.available) throw Error("Local server unavailable.");
  let embeddings = option.saved;
  if (!embeddings) {
    const items = embeddingItems(await discover());
    embeddings = await choose(items, { title: "How should Memro search memories?" });
    if (!embeddings) return null;
    if (!items.some(item => item.value === embeddings)) throw Error("Unavailable search option.");
  }
  const provider = providerName(embeddings);
  const disclosure = provider
    ? "Stored locally. Memory and query text goes to " + provider + " when enabled. API charges may apply."
    : "Memories and searches stay on this computer.";
  return { storage, embeddings, disclosure };
}
