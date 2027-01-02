// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// `memro run <claude|codex> "<task>"` hands off to memrod, Memro's agent
// runtime in Go (memrod/, ADR 0039): it starts the agent in a worktree and
// routes its permission prompts to the Memro apps. This file only finds or
// downloads the memrod binary for this machine and runs it.
import { cliCommand } from "./workspace.js";
import { spawn } from "./child.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { memroHome } from "./home.js";
import { onPath } from "./clients.js";

const REPO = "memrohq/memro";
const binDir = () => path.join(memroHome(), ".memro", "bin");
const INSTALL = "Install it with `go install github.com/memrohq/memro/memrod@latest`, or set MEMROD_BIN.";

/** The release asset for this machine, e.g. memrod-darwin-arm64, or null where there is none. */
export function assetName(platform = process.platform, arch = process.arch) {
  const goArch = { arm64: "arm64", x64: "amd64" }[arch];
  if (platform === "win32" && goArch) return `memrod-windows-${goArch}.exe`;
  return ["darwin", "linux"].includes(platform) && goArch ? `memrod-${platform}-${goArch}` : null;
}

const EXE = process.platform === "win32" ? ".exe" : "";

/** The newest memrod this machine already downloaded, if any. */
function cached() {
  try {
    return fs.readdirSync(binDir()).filter((f) => /^memrod-v[\d.]+(\.exe)?$/.test(f)).sort().map((f) => path.join(binDir(), f)).pop() || null;
  } catch {
    return null;
  }
}

// Status is local. Never download a binary or require connectivity to read it.
export function installedMemrod() {
  return process.env.MEMROD_BIN || (onPath("memrod") ? "memrod" : cached());
}

/** The memrod to run: $MEMROD_BIN, memrod on PATH, or the latest release's,
 * downloaded once per release and checked against its .sha256. */
export async function findMemrod({ env = process.env, fetchImpl = fetch, log = () => {} } = {}) {
  if (env.MEMROD_BIN) return env.MEMROD_BIN;
  if (onPath("memrod")) return "memrod";
  const asset = assetName();
  if (!asset) throw new Error(`${cliCommand()} run isn't available on ${process.platform}/${process.arch} yet. ${INSTALL}`);
  let tag;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${REPO}/releases/latest`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) tag = (await res.json()).tag_name;
  } catch { /* offline: use the copy we have */ }
  if (!tag) {
    const have = cached();
    if (have) return have;
    throw new Error(`Couldn't reach GitHub to download memrod. ${INSTALL}`);
  }
  const file = path.join(binDir(), `memrod-${tag}${EXE}`);
  if (fs.existsSync(file)) return file;

  log(`Downloading memrod ${tag} for ${asset.slice("memrod-".length).replace(/\.exe$/, "")}…`);
  const url = `https://github.com/${REPO}/releases/download/${tag}/${asset}`;
  const [bin, sum] = await Promise.all([fetchImpl(url), fetchImpl(`${url}.sha256`)]);
  if (!bin.ok || !sum.ok) throw new Error(`The ${tag} release has no ${asset}. ${INSTALL}`);
  const bytes = Buffer.from(await bin.arrayBuffer());
  const want = (await sum.text()).trim().split(/\s+/)[0];
  if (crypto.createHash("sha256").update(bytes).digest("hex") !== want) throw new Error(`memrod ${tag} didn't match its checksum, so it wasn't run.`);
  fs.mkdirSync(binDir(), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, bytes, { mode: 0o755 });
  fs.renameSync(`${file}.tmp`, file); // never leave a half-written binary behind
  return file;
}

export async function run(opts, { dim = (s) => s } = {}) {
  const bin = await findMemrod({ log: (m) => console.log(dim(m)) });
  const args = ["run", ...opts.args, ...(opts.here ? ["--here"] : []), ...(opts.listen ? ["--listen"] : []), ...(opts.passthrough.length ? ["--", ...opts.passthrough] : [])];
  // Ctrl-C reaches memrod too (same terminal): it stops the agent, then exits.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  try {
    const code = await new Promise((resolve, reject) => {
      const child = spawn(bin, args, { stdio: "inherit" });
      child.on("error", reject);
      child.on("exit", (c, signal) => resolve(c ?? (signal ? 1 : 0)));
    });
    if (code) process.exitCode = code;
  } finally {
    process.off("SIGINT", ignore);
  }
}

/** `memro board`: memrod's live terminal board (#367). Where this machine has no
 * memrod build, show the board once with `fallback` instead. */
export async function board(opts, { dim = (s) => s, fallback } = {}) {
  let bin;
  try {
    bin = await findMemrod({ log: (m) => console.log(dim(m)) });
  } catch (err) {
    console.log(dim(`${err.message} Showing the board once instead.`));
    return fallback(opts);
  }
  const code = await new Promise((resolve, reject) => {
    const child = spawn(bin, ["board"], { stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (c, signal) => resolve(c ?? (signal ? 1 : 0)));
  });
  if (code) process.exitCode = code;
}
