// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

const LIMIT = 32 * 1024 * 1024;
const base = "https://github.com/memrohq/memro/releases/download/";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

export function bloodAsset(platform = process.platform, arch = process.arch) {
  const key = platform + "-" + arch;
  if (!["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64"].includes(key)) {
    throw Error("No tested Memro Blood build for " + platform + "/" + arch + `. Use ${cliCommand()} local on for Node.`);
  }
  const pins = JSON.parse(fs.readFileSync(new URL("./blood-release.json", import.meta.url), "utf8"));
  const name = "memro-blood-" + key + (platform === "win32" ? ".exe" : "");
  const hash = pins.sha256?.[name];
  if (!/^memro-blood-v\d+\.\d+\.\d+$/.test(pins.tag) || !/^[0-9a-f]{64}$/.test(hash)) {
    throw Error(`Missing Blood release pin. Use ${cliCommand()} local on for Node.`);
  }
  return { url: base + pins.tag + "/" + name, hash };
}

export function verifiedBinary(file, asset = bloodAsset()) {
  const dir = path.dirname(file);
  const folder = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!folder) return false;
  if (!folder.isDirectory()) throw Error("Expected a private bin directory, not a link.");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.size > LIMIT || digest(fs.readFileSync(file)) !== asset.hash) {
    throw Error(`Installed Blood binary failed SHA256 verification. Move it aside and retry, or use ${cliCommand()} local on for Node.`);
  }
  return true;
}

async function download(asset, request) {
  const options = { redirect: "manual", credentials: "omit", signal: AbortSignal.timeout(60000) };
  let res = await request(asset.url, options);
  if ([301, 302, 303, 307, 308].includes(res.status)) {
    await res.body?.cancel();
    const next = new URL(res.headers.get("location"));
    if (next.origin !== "https://release-assets.githubusercontent.com" || next.username || next.password) {
      throw Error("Unexpected Blood download redirect.");
    }
    res = await request(next.href, options);
  }
  if (res.status !== 200 || !res.body || Number(res.headers.get("content-length")) > LIMIT) {
    await res.body?.cancel();
    throw Error("Blood download unavailable or too large (HTTP " + res.status + ").");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > LIMIT) throw Error("Blood download exceeds the size limit.");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (!size || digest(bytes) !== asset.hash) throw Error("Blood download failed SHA256 verification.");
  return bytes;
}

// The user explicitly selected --fast. No network on a cache hit or during
// startup fallback. Verify before making bytes executable or stopping Node.
export async function installBlood(file, asset = bloodAsset(), request = fetch) {
  if (verifiedBinary(file, asset)) return;
  const dir = path.dirname(file);
  const tmp = path.join(dir, ".blood-" + randomUUID());
  let created = false;
  try {
    const bytes = await download(asset, request);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (verifiedBinary(file, asset)) return;
    const fd = fs.openSync(tmp, "wx", 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (!verifiedBinary(tmp, asset)) throw Error("Missing downloaded executable.");
    fs.chmodSync(tmp, 0o700);
    // Atomic no-clobber publication. Accept only an identical concurrent win.
    try { fs.linkSync(tmp, file); }
    catch (err) { if (err.code !== "EEXIST" || !verifiedBinary(file, asset)) throw err; }
  } catch (err) {
    throw Error("Could not install experimental Blood. " + err.message + ` Use ${cliCommand()} local on for Node.`, { cause: err });
  } finally {
    if (created) fs.rmSync(tmp, { force: true });
  }
}
