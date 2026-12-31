// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const revision = "ea104dacec62c0de699686887e3f920caeb4f3e3";

const runtime = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/";
export const localProfile = { model: "Xenova/bge-small-en-v1.5", version: revision + "-q8-cls-v1", dims: 384 };
const shared = [
  [runtime, "ort.wasm.min.mjs", 48259, "6ef726f355b791129f7ddf3f62e7877a16b9b777abe87004b8ab306e6b9cf265"],
  [runtime, "ort-wasm-simd-threaded.mjs", 20856, "30dd851d9c00622940500f71ddd2ff8820c5cb65270816080175b958705385a8"],
  [runtime, "ort-wasm-simd-threaded.wasm", 11210254, "71aef04959c5c1b6de461b6538e2058e306610034a85aad2742d0c7fd4533fe4"],
];
const vocab = ["vocab.txt", 231508, "07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3"];
function bundle(profile, bytes, sha) {
  const hf = "https://huggingface.co/" + profile.model + "/resolve/" + profile.version.split("-")[0] + "/";
  const assets = [...shared, [hf + "onnx/", "model_quantized.onnx", bytes, sha]];
  assets.push([hf, ...vocab]);
  return { ...profile, assets, bytes: assets.reduce((n, [, , size]) => n + size, 0) };
}
export const localModels = [
  bundle(localProfile, 34014426, "6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4"),
];
export function localModel(name = localProfile.model) {
  const profile = localModels.find(p => p.model === name || p.model === "Xenova/" + name);
  if (!profile) throw Error("Unknown local model.");
  return profile;
}
export const downloadBytes = localModels[0].bytes;
export const modelDir = (root, name) => path.join(root, "models", localModel(name).version);

function check(data, size, hash) {
  if (data.length !== size || createHash("sha256").update(data).digest("hex") !== hash) {
    throw Error("Invalid local model file. Run connect again to repair it.");
  }
}

// Status is read-only. Check the pinned bytes without importing the runtime
// or loading the entire model into memory just to diagnose a broken install.
export function modelFilesStatus(dir, assets) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    for (const [, name, size, hash] of assets) {
      const file = path.join(dir, name);
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size !== size) return "invalid";
      const fd = fs.openSync(file, "r");
      try {
        const digest = createHash("sha256");
        let left = size;
        while (left) {
          const n = fs.readSync(fd, buffer, 0, Math.min(left, buffer.length), null);
          if (!n) return "invalid";
          digest.update(buffer.subarray(0, n));
          left -= n;
        }
        if (digest.digest("hex") !== hash) return "invalid";
      } finally { fs.closeSync(fd); }
    }
    return "verified";
  } catch (error) {
    return error.code === "ENOENT" ? "missing" : "unreadable";
  }
}

// Called only after the wizard finishes. Corrupt or interrupted downloads
// never become executable, and a complete cache needs no network.
export async function installModel(dir, fetchImpl = fetch, model) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [base, name, size, hash] of localModel(model).assets) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) {
      try { check(fs.readFileSync(file), size, hash); continue; } catch { /* replace after verification */ }
    }
    const res = await fetchImpl(base + name, { signal: AbortSignal.timeout(180000) });
    if (!res.ok) throw Error("Model download failed (" + res.status + ").");
    const data = Buffer.alloc(size);
    let offset = 0;
    for await (const chunk of res.body) {
      if (chunk.length > size - offset) throw Error("Unexpected model download size.");
      data.set(chunk, offset);
      offset += chunk.length;
    }
    check(data.subarray(0, offset), size, hash);
    const temp = file + "." + randomUUID();
    try {
      fs.writeFileSync(temp, data, { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
  }
}

// BGE's uncased BERT WordPiece vocabulary. Reserve room for [CLS] and [SEP].
export function tokenize(text, vocab) {
  const ids = [101];
  const plain = text.toLowerCase().normalize("NFD").replace(/\p{Mn}/gu, "")
    .replace(/([\p{Script=Han}\p{P}!-/:-@[-`{-~])/gu, " $1 ");
  for (const word of plain.split(/\s+/u)) {
    if (!word) continue;
    const pieces = [];
    for (let i = 0; i < word.length;) {
      let end = word.length > 100 ? i : word.length;
      while (end > i && !vocab.has((i ? "##" : "") + word.slice(i, end))) end--;
      if (end === i) { pieces.length = 0; pieces.push(100); break; }
      pieces.push(vocab.get((i ? "##" : "") + word.slice(i, end)));
      i = end;
    }
    ids.push(...pieces);
    if (ids.length >= 511) break;
  }
  return [...ids.slice(0, 511), 102];
}

export function unitVector(values, dims) {
  if (values?.length !== dims) throw Error("Unexpected embedding dimensions.");
  const v = Float32Array.from(values);
  let norm = 0;
  for (const x of v) norm += x * x;
  if (!(norm > 0 && Number.isFinite(norm))) throw Error("Invalid embedding.");
  norm = Math.sqrt(norm);
  for (let i = 0; i < dims; i++) v[i] /= norm;
  return v;
}

export async function loadLocalModel(dir, model) {
  const { dims, assets } = localModel(model);
  const files = {};
  for (const [, name, size, hash] of assets) {
    const data = fs.readFileSync(path.join(dir, name));
    check(data, size, hash);
    files[name] = data;
  }
  const words = new Map(files["vocab.txt"].toString().split(/\r?\n/).map((word, i) => [word, i]));
  const ort = await import(pathToFileURL(path.join(dir, "ort.wasm.min.mjs")).href);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmBinary = files["ort-wasm-simd-threaded.wasm"];
  const session = await ort.InferenceSession.create(files["model_quantized.onnx"], { executionProviders: ["wasm"] });
  return async (text, query = false) => {
    const ids = tokenize((query ? "Represent this sentence for searching relevant passages: " : "") + text, words);
    const tensor = values => new ort.Tensor("int64", values, [1, ids.length]);
    const output = await session.run({
      input_ids: tensor(BigInt64Array.from(ids, BigInt)),
      attention_mask: tensor(new BigInt64Array(ids.length).fill(1n)),
      ...(session.inputNames.includes("token_type_ids") && { token_type_ids: tensor(new BigInt64Array(ids.length)) }),
    });
    return unitVector(output.last_hidden_state.data.subarray(0, dims), dims);
  };
}

export function profileFor(config) {
  switch (config?.provider) {
    case "local": return localModel(config.model);
    case "openai": return { model: "text-embedding-3-small", version: "openai-v1", dims: 1536 };
    case "voyage": return { model: "voyage-3.5-lite", version: "voyage-v1", dims: 1024 };
    case "ollama":
      if (!config.model || !config.digest) throw Error("Missing local Ollama model identity.");
      return { model: config.model, version: "ollama-" + config.digest };
    default: throw Error("Unknown embedding provider.");
  }
}

export async function createEmbedder(config, dir, { env = process.env, fetchImpl = fetch } = {}) {
  const profile = profileFor(config);
  if (config.provider === "local") return loadLocalModel(dir, config.model);
  const ollama = config.provider === "ollama";
  const voyage = config.provider === "voyage";
  const key = voyage ? env.VOYAGE_API_KEY : env.OPENAI_API_KEY;
  if (!ollama && !key?.trim()) throw Error("Provider key unavailable.");
  const url = ollama ? "http://127.0.0.1:11434/api/embed" :
    voyage ? "https://api.voyageai.com/v1/embeddings" : "https://api.openai.com/v1/embeddings";
  return async (text, query = false) => {
    if (ollama) {
      const { discoverEmbeddings } = await import("./embedding-choices.js");
      const local = await discoverEmbeddings({ env, fetchImpl, preferredModel: profile.model });
      if (local.ollamaModel !== profile.model || local.ollamaDigest !== config.digest) {
        throw Error("Ollama model changed. Reconnect before indexing.");
      }
    }
    const res = await fetchImpl(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json", ...(!ollama && { Authorization: "Bearer " + key }) },
      body: JSON.stringify({ model: profile.model, input: text, ...(voyage && { input_type: query ? "query" : "document" }) }),
    });
    if (!res.ok) throw Error("Embedding provider unavailable.");
    const data = await res.json();
    const values = ollama ? data.embeddings?.[0] : data.data?.[0]?.embedding;
    if (!Array.isArray(values) || !values.length || values.length > 8192) throw Error("Missing embedding.");
    return unitVector(values, profile.dims || values.length);
  };
}
