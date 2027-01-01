// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Private child of quickstart. The coordinator and fresh MCP processes
// share only this disposable profile. Nothing is added to the user's notes.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "./child.js";

const [, , hooks, profile] = process.argv;
const home = process.env.MEMRO_HOME;
if (!home || home !== process.cwd() || !path.basename(home).startsWith("memro-quickstart-")) {
  throw Error("Expected a private quickstart directory");
}
const dir = path.join(home, ".memro");
fs.mkdirSync(dir, { mode: 0o700 });
fs.writeFileSync(path.join(dir, "credentials.json"), '{"mode":"local"}', { mode: 0o600 });
const { content, query } = JSON.parse(fs.readFileSync(0, "utf8"));
const { serve } = await import(pathToFileURL(path.join(hooks, "memro-local.mjs")));
const server = await serve({ port: 0, cloud: null, loadCloud: () => null });

function call(name, args) {
  const launcher = [path.join(hooks, "memro-mcp.mjs")];
  if (profile === "lite") launcher.push("--tools=lite");
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, launcher, { timeout: 5000 }, (error, stdout) => {
      if (error) return reject(error);
      try {
        const { result } = JSON.parse(stdout);
        if (result.isError) throw Error(name);
        resolve(JSON.parse(result.content[0].text));
      } catch (err) { reject(err); }
    });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: args } }) + "\n");
  });
}

try {
  const project_id = "quickstart";
  const saved = await call("remember", { content, project_id });
  const hit = (await call("recall", { query, project_id, limit: 1 })).results?.[0];
  if (!saved.id || hit?.id !== saved.id || hit.content !== content ||
      (profile !== "lite" && hit.project_id !== project_id)) throw Error("Could not verify recall");
  // Lite intentionally omits project_id. Check scope with a second project.
  const other = await call("recall", { query, project_id: "other", limit: 1 });
  if (other.results.length) throw Error("Unexpected cross-project result");
  process.stdout.write(JSON.stringify(hit.content));
} finally {
  await server.close();
}
