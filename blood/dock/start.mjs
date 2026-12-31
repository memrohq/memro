// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Run inside a Dock workspace. Never import a host profile.
import fs from "node:fs";
import path from "node:path";
import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { spawn } from "../../cli/src/child.js";
import { readLocal, localFile } from "../../cli/src/local.js";
import { switchEngine } from "../../cli/src/local-fast.js";

if (process.platform !== "linux" || process.env.HOME !== "/workspace" ||
    (process.env.MEMRO_HOME && process.env.MEMRO_HOME !== "/workspace") ||
    process.env.MEMRO_API_KEY || process.env.MEMRO_API_URL) throw Error("Use an offline Dock guest with its own /workspace home.");
const dir = path.dirname(localFile());
const credentials = JSON.parse(fs.readFileSync(path.join(dir, "credentials.json")));
if (credentials.mode !== "local" || credentials.api_key || credentials.api_key_store) throw Error("Offline mode required.");
const flags = process.argv.slice(2);
if (flags.length && flags.join(" ") !== "--fast") throw Error("Usage: node blood/dock/start.mjs [--fast]");
const fast = flags.length === 1;
process.env.MEMRO_LOCAL_PORT = "0";

async function running() {
  const { port, token, pid } = readLocal();
  if (!token || !Number.isInteger(port) || !pid) return null;
  const nonce = randomUUID();
  const res = await fetch("http://127.0.0.1:" + port + "/health?nonce=" + nonce,
    { signal: AbortSignal.timeout(1000), redirect: "error" }).catch(() => null);
  if (!res) return null;
  const h = await res.json();
  if (h.pid !== pid || h.proof !== createHmac("sha256", token).update(nonce).digest("hex")) throw Error("Coordinator identity mismatch.");
  return h.engine || "node";
}

async function launch() {
  const current = await running();
  if (current === (fast ? "blood" : "node")) return current;
  if (fast) {
    try {
      await switchEngine({ fast: true, enabled: true });
      return "blood";
    } catch (error) {
      console.error("Blood unavailable:", error.message, "Trying Node under the same writer lock.");
      if (await running() === "node") return "node";
    }
  }
  if (readLocal().engine === "blood") await switchEngine({ fast: false, enabled: true });
  // Bind port 0 in the guest. No Docker port is exposed.
  const url = new URL("../../cli/src/local.js", import.meta.url);
  const code = `import {serve} from ${JSON.stringify(url.href)};
    const s = await serve({port:0, cloud:null});
    process.on("SIGTERM",()=>{s.close();process.exit(0)});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
    cwd: dir, detached: true, stdio: "ignore",
    env: { HOME: "/workspace", MEMRO_HOME: "/workspace", MEMRO_KEYCHAIN: "off", PATH: process.env.PATH },
  });
  child.unref();
  for (let i = 0; i < 200 && child.exitCode === null; i++) {
    await wait(50);
    if (readLocal().pid === child.pid && await running() === "node") return "node";
  }
  child.kill();
  throw Error("No confirmed coordinator. Check the workspace writer lock.");
}
console.log(JSON.stringify({ engine: await launch(), pid: readLocal().pid }));
