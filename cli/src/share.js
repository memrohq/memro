// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
// Confirmation is bound to a specific server preview. In particular --yes
// must never authorize sharing a new or changed selection of personal facts.
export async function share(args, api, token, request, out = console.log) {
  if (!token) throw Error(`Run ${cliCommand()} login before sharing memories.`);
  const usage = `Choose one selection: ${cliCommand()} share --team <id> (--project <id> | --topic <topic> | --all) [--confirm <preview>] or --undo <batch>.`;
  const options = new Map();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (options.has(flag) || !["--team", "--project", "--topic", "--all", "--confirm", "--undo"].includes(flag)) throw Error(usage);
    const value = flag === "--all" ? true : args[++i]?.trim();
    if (!value || String(value).startsWith("--")) throw Error(usage);
    options.set(flag, value);
  }
  const team = options.get("--team");
  const keys = ["--project", "--topic", "--all", "--undo"].filter(key => options.has(key));
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(team) || keys.length !== 1 ||
    (options.has("--undo") && options.has("--confirm"))) throw Error(usage);
  const field = keys[0] === "--project" ? "project_id" : keys[0].slice(2);
  const json = { [field]: options.get(keys[0]) };
  if (options.has("--confirm")) json.confirm = options.get("--confirm");
  const { ok, data } = await request(api, "/teams/" + team + "/memories/share", { method: "POST", key: token, json });
  if (!ok) throw Error(data?.message || data?.error || "Could not share memories.");
  if (json.undo) return out(`Returned ${data.count} memories to personal scope.`);
  if (json.confirm) {
    out(`Shared ${data.count} memories with ${team}.`);
    if (data.batch_id) out(`Undo with ${cliCommand()} share --team ${team} --undo ${data.batch_id}`);
    return;
  }
  out(`Preview for ${team} · ${data.count} eligible memories. Nothing shared yet.`);
  for (const [project, count] of Object.entries(data.projects)) out(`  ${project || "(global)"} · ${count}`);
  for (const line of data.sample) out("  • " + line.replace(/\s+/g, " "));
  if (data.count) out("To share this selection, repeat the command with --confirm " + data.token);
}
