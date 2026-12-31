// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHmac, randomBytes } from "node:crypto";

async function local([op, , ...words]) {
  const env = process.env;
  const dir = join(env.MEMRO_HOME || env.USERPROFILE || env.HOME, ".memro");
  const read = file => JSON.parse(readFileSync(join(dir, file), "utf8"));
  const creds = read("credentials.json");
  if (env.MEMRO_API_KEY || env.MEMRO_API_URL || creds.mode !== "local" || "api_key" in creds || "local_stack" in creds) throw Error();
  const { port, token, enabled } = read("local.json");
  if (enabled !== true || !Number.isInteger(port) || port < 1024 || port > 65535 || port === 47817 ||
      typeof token !== "string" || token.length < 32) throw Error();
  const nonce = randomBytes(24).toString("hex");
  const get = async (route, auth = true) => {
    const r = await fetch("http://127.0.0.1:" + port + route, {
      redirect: "error", signal: AbortSignal.timeout(5000),
      headers: auth ? {Authorization: "Bearer " + token} : {},
    });
    if (!r.ok) throw Error();
    return r.json();
  };
  const health = await get("/health?nonce=" + nonce, false);
  if (health.proof !== createHmac("sha256", token).update(nonce).digest("hex")) throw Error();
  if (op === "statusline" && !words.length) {
    const { claims, intents } = await get("/coordination/active");
    const count = claims.filter(c=>!c.released_at).length;
    const session = env.MEMRO_SESSION;
    if (!session || (health.engine==="blood" && !health.local_intents)) return "Memro | claims " + count + " | messages - | inbox -";
    if (session.length>200) throw Error();
    const { readSeen } = await import("../../cli/src/inbox-seen.js");
    const seen = new Set(readSeen(session,join(dir,"..")));
    const mine = intents.filter(m=>m.resource==="inbox/"+session);
    return "Memro | claims " + count + " | messages " + mine.length + " | inbox " + mine.filter(m=>!seen.has(m.id)).length;
  }
  if (op === "status" && !words.length) return {engine: health.engine === "blood" ? "blood" : "node", port, online: true};
  if (op === "claims" && !words.length) return get("/coordination/active");
  const scoped = words[0] === "--project";
  const project = scoped ? words.splice(0, 2)[1] : "";
  const query = words.join(" ").trim();
  if (op !== "recall" || !query || (scoped && !project?.trim())) throw Error();
  const result = await get("/search?" + new URLSearchParams({query, limit: "10", project_id: project || nonce}));
  if (!Array.isArray(result.results)) throw Error();
  result.results = result.results.filter(row => !row.project_id || row.project_id === project);
  return result;
}

try {
  const args = process.argv.slice(2);
  if (args[0] === "statusline" && args[1] === "--prompt" && args[2] === "--claude" && args.length === 3) {
    const {shortSessionId}=await import("../../cli/src/workspace.js");
    const {session_id}=JSON.parse(readFileSync(0,"utf8"));
    process.env.MEMRO_SESSION=session_id ? "claude-code:"+shortSessionId(String(session_id),"claude-code") : "";
    args.pop();
  }
  if (args[0] === "statusline" && args[1] === "--prompt" && args.length === 2) console.log(await local(args));
  else if (args[1] !== "--local-json") await (await import("../../cli/src/cli.js")).main(args);
  else console.log(JSON.stringify(await local(args)));
} catch (err) {
  console.error(process.argv[3] === "--local-json" ?
    "Local command unavailable. Check the offline coordinator and arguments, or use the standard Node CLI." : err.message);
  process.exitCode = 1;
}
