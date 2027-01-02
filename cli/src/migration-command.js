// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
import fs from "node:fs";
import path from "node:path";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { readLocal } from "./local.js";

const usage = (cmd = cliCommand()) => `Usage: ${cmd} migration claim DIR [NUMBER] | renew|release|merge DIR NUMBER LEASE_ID --from SESSION`;

function streamPart(value) {
  if (process.platform !== "win32") return value;
  return value.replaceAll("\\", "/").replace(/[A-Z]/g, c => c.toLowerCase())
    .replace(/^\/\/\?\/unc\//, "//").replace(/^\/\/\?\//, "");
}

// The same directory in linked worktrees must yield the same stream even
// when there is no remote. Never send a checkout path or remote URL.
export function migrationStream(directory) {
  const dir = fs.realpathSync.native(directory);
  let key = [dir];
  for (let top = dir; ; top = path.dirname(top)) {
    const marker = path.join(top, ".git");
    if (fs.existsSync(marker)) {
      let git = marker;
      if (fs.lstatSync(marker).isFile()) {
        const ptr = fs.readFileSync(marker, "utf8");
        if (!ptr.startsWith("gitdir: ")) throw Error("Invalid Git worktree pointer.");
        git = path.resolve(top, ptr.slice(8).trim());
      }
      const common = path.join(git, "commondir");
      if (fs.existsSync(common)) git = path.resolve(git, fs.readFileSync(common, "utf8").trim());
      key = [fs.realpathSync.native(git), path.relative(top, dir) || "."];
      break;
    }
    if (top === path.dirname(top)) break;
  }
  return createHash("sha256").update(JSON.stringify(key.map(streamPart))).digest("hex");
}

export async function migrationCommand(opts, session) {
  const [op, dir, raw, lease_id] = opts.args;
  const claim = op === "claim";
  if (!dir || (claim ? ![2,3].includes(opts.args.length) :
      !["release","renew","merge"].includes(op) || opts.args.length !== 4 || !lease_id)) throw Error(usage());
  if (!session?.trim() || session === "user") throw Error("Supply a distinct --from SESSION or MEMRO_SESSION.");
  const minutes = Number(opts.minutes ?? 15);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) throw Error("--minutes must be 1 to 120.");
  const stream = migrationStream(dir);
  let number = Number(raw);
  if (raw !== undefined && (!/^\d+$/.test(raw) || number < 1 || number > 999999999999)) throw Error("Invalid migration number.");
  if (claim) {
    let highest = 0;
    for (const name of fs.readdirSync(dir)) {
      const match = /^(\d+)/.exec(name);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    if (raw === undefined) number = highest + 1;
    if (number <= highest || number > 999999999999) throw Error("Choose a number above the existing migration prefixes.");
  }
  const { enabled, port, token } = readLocal();
  if (!enabled || !Number.isInteger(port) || port < 1 || port > 65535 || !token) throw Error("Start the offline coordinator first.");
  const url = "http://127.0.0.1:" + port;
  const nonce = randomUUID();
  const health = await fetch(url+"/health?nonce="+nonce, { redirect:"error", signal:AbortSignal.timeout(3000) });
  if (!health.ok || (await health.json()).proof !== createHmac("sha256",token).update(nonce).digest("hex")) {
    throw Error("Cannot verify the offline coordinator.");
  }
  const action = claim && raw !== undefined ? "reserve" : op;
  const res = await fetch(url+"/coordination/migration", {
    method:"POST", redirect:"error", signal:AbortSignal.timeout(10000),
    headers:{ Authorization:"Bearer "+token, "Content-Type":"application/json" },
    body:JSON.stringify({action,stream,number,session_id:session,lease_id,ttl_seconds:minutes*60}),
  });
  if (res.status === 404) throw Error("Restart with a coordinator supporting migration claims.");
  const result = await res.json();
  if (!res.ok) throw Error(result.message || "Migration request failed.");
  if (result.granted === false) process.exitCode = 2;
  console.log(JSON.stringify({...result, prefix:String(result.number).padStart(4,"0")}));
}
