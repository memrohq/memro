// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { discoverEmbeddings, embeddingItems } from "./embedding-choices.js";
import { localServerOption } from "./local-stack.js";

const providerName = choice => choice === "openai" ? "OpenAI" : choice === "voyage" ? "Voyage AI" : null;

// Collect choices only. Do not write a config, pull weights or start services
// until the user finishes tool selection.
export async function chooseMemorySetup({ where, choose, server = localServerOption, discover = discoverEmbeddings,
  previous, backToken = Symbol("back"), warn = () => {} }) {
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
  let storage = previous?.storage, embeddings = previous?.embeddings;
  // Returning from Tools resumes the last question. A saved server model
  // is fixed until a rebuild, so only its storage question was shown.
  let resume = choices.some(i => i.value === storage) && !(storage === "docker" && option.saved);
  for (;;) {
    if (!resume) {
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
    const found = await discover();
    const items = embeddingItems(found);
    const keyword = items.find(i => i.value === "keywords");
    if (storage === "light") {
      items.splice(items.indexOf(keyword), 1);
      items.unshift(keyword);
    }
    for (const [value, name, key] of [["openai", "OpenAI", "OPENAI_API_KEY"], ["voyage", "Voyage AI", "VOYAGE_API_KEY"]]) {
      if (!items.some(i => i.value === value)) items.push({ value, label: name + " · own key", hint: "Requires " + key, needs: key });
    }
    if (storage === "light") {
      for (const item of items) if (item !== keyword) {
        item.label = item.label.replace(" (recommended)", "");
        item.hint = "Full server required · " + item.hint;
      }
    }
    const choice = await choose(items, { title: "How should Memro search memories?", back: true,
      defaultIndex: Math.max(0, items.findIndex(i => i.value === embeddings)) });
    if (!choice) return null;
    if (choice === backToken) continue;
    const selected = items.find(item => item.value === choice);
    if (!selected) throw Error("Unavailable search option.");
    if (storage === "light" && choice !== "keywords") {
      warn(option.available ? "Choose Full local server for model search." : option.reason);
      resume = !option.available;
      continue;
    }
    if (selected.needs) {
      warn("Set " + selected.needs + " before running connect, or choose another search method.");
      resume = true;
      continue;
    }
    embeddings = choice;
    break;
  }
  if (storage === "light") {
    return { storage, embeddings, disclosure: "Memories and keyword searches stay on this computer." };
  }
  const provider = providerName(embeddings);
  const disclosure = provider
    ? "Stored locally. Memory and query text goes to " + provider + " when enabled. API charges may apply."
    : "Memories and searches stay on this computer.";
  return { storage, embeddings, disclosure };
}
