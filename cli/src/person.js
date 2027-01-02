// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// A person's session for the CLI (#367): answering an agent's prompt or
// reviewing a task needs a signed-in person, not an agent's API key (the
// server ignores answers sent with a key, which a prompt-injected agent could
// hold). `memro login` signs in with an emailed code; the desktop app's saved
// session for the same server is reused, so nobody signs in twice.

import { cliCommand } from "./workspace.js";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { memroHome } from "./home.js";

const sessionFile = () => path.join(memroHome(), ".memro", "session.json");
const desktopFile = () => path.join(memroHome(), ".memro", "desktop-workspace-session.json");
const sameAPI = (a = "", b = "") => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/** The saved person session for `api`, or "" when there is none. */
export function personToken(api, env = process.env) {
  if (env.MEMRO_HUMAN_SESSION_TOKEN) return env.MEMRO_HUMAN_SESSION_TOKEN;
  for (const file of [sessionFile(), desktopFile()]) {
    try {
      const s = JSON.parse(fs.readFileSync(file, "utf8"));
      if (s.token && sameAPI(s.api, api)) return s.token;
    } catch { /* not signed in there */ }
  }
  return "";
}

/** `memro login [--email you@…]`: sign in as a person with an emailed code. */
export async function login(opts, { api, ask = askLine, fetchImpl = fetch, out = console.log } = {}) {
  const email = (opts.email || await ask("Email: ")).trim();
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new Error("Enter the email you use for Memro.");
  const post = async (route, json) => {
    const res = await fetchImpl(`${api}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(json) });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
    if (!res.ok) throw new Error(data?.message || data?.error || `Memro API returned ${res.status}`);
    return data;
  };
  await post("/auth/login", { email });
  out(`We sent a sign-in code to ${email}.`);
  const code = (await ask("Code: ")).trim();
  const { token } = await post("/auth/verify", { email, code });
  if (!token) throw new Error("Sign-in didn't return a session.");
  fs.mkdirSync(path.dirname(sessionFile()), { recursive: true, mode: 0o700 });
  fs.writeFileSync(sessionFile(), JSON.stringify({ api, email, token, saved_at: new Date().toISOString() }), { mode: 0o600 });
  out("Signed in. You can now approve, deny and review from the CLI (the session lasts 7 days).");
  return token;
}

export async function askLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try { return await rl.question(question); } finally { rl.close(); }
}

/** `memro approve <agent>` / `memro deny <agent> [reason]`: answer an agent
 * waiting for you, as yourself. memrod (memro run) allows only an exact "yes";
 * any other text denies and is passed on as the instruction, so approve sends
 * "yes" alone and deny sends "no" or "No: <reason>". */
export async function answer(verdict, opts, { api, fetchImpl = fetch, out = console.log, env = process.env } = {}) {
  const [to, ...words] = opts.args;
  const extra = words.join(" ").trim();
  if (!to) throw new Error(verdict === "yes" ? `Usage: ${cliCommand()} approve <agent>` : `Usage: ${cliCommand()} deny <agent> [reason]`);
  if (verdict === "yes" && extra) throw new Error(`approve takes no text: to allow with changes, deny with your instruction (${cliCommand()} deny <agent> "<what to do instead>").`);
  const token = personToken(api, env);
  if (!token) throw new Error(`Answering an agent needs you signed in as yourself: run \`${cliCommand()} login\` first.`);
  const intent = verdict === "yes" ? "yes" : extra ? `No: ${extra}` : "no";
  const res = await fetchImpl(`${api}/coordination/intent`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Session-Id": "cli-person" },
    body: JSON.stringify({ resource: `inbox/${to}`, intent, session_id: "user", ttl_seconds: 7200 }),
  });
  if (res.status === 401) throw new Error(`Your sign-in expired: run \`${cliCommand()} login\` again.`);
  if (!res.ok) throw new Error(`Couldn't answer ${to}: Memro API returned ${res.status}`);
  out(verdict === "yes" ? `Approved: ${to} continues.` : `Denied: ${to} won't do it${extra ? `, and gets “${extra}”` : ""}.`);
}
