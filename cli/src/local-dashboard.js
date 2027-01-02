// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { currentCodingLinks } from "./coding-graph.js";

function shell() {
  // The script and stylesheet are fixed at build time. No note, session,
  // address or credential is interpolated into the document.
  const html = fs.readFileSync(new URL("./dashboard.html", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const digest = text => "'sha256-" + createHash("sha256").update(text).digest("base64") + "'";
  const csp = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; " +
    "connect-src 'self'; img-src data:; script-src " + digest(html.match(/<script>([\s\S]*?)<\/script>/)[1]) +
    "; style-src " + digest(html.match(/<style>([\s\S]*?)<\/style>/)[1]);
  return { html, csp };
}

async function readField(req, keys, max) {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") return;
  const parts = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 4096) return;
    parts.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(parts).toString("utf8"));
  const fields = Object.keys(data ?? {});
  if (fields.length === 1 && keys.includes(fields[0]) && typeof data[fields[0]] === "string" &&
      data[fields[0]].length <= max) return data;
}

// The CLI mints short-lived, read-only tickets. Never give browser scripts
// the coordinator capability used by edit hooks. Restart revokes all tickets.
export function dashboard({ token, machine, memory, boardClaims, now = Date.now }) {
  const tickets = new Map();
  let document;
  return async (req, res, send) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "DENY");
    const host = "127.0.0.1:" + req.socket.localPort;
    const { origin, authorization, "sec-fetch-site": site } = req.headers;
    if (req.headers.host !== host || (origin !== undefined && origin !== "http://" + host) ||
        (site !== undefined && site !== "same-origin" && site !== "none")) return send(403, "Forbidden");
    if (req.method === "GET" && req.url === "/dashboard") {
      document ??= shell();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": document.csp });
      return res.end(document.html);
    }
    if (req.method !== "POST") return send(405, "Method not allowed");
    for (const [key, value] of tickets) if (value.until <= now()) tickets.delete(key);
    if (req.url === "/dashboard/ticket") {
      if (origin !== undefined || site !== undefined) return send(403, "Forbidden");
      if (authorization !== "Bearer " + token) return send(401, "Unauthorized");
      const command = await readField(req, ["project_id", "revoke_project"], 200);
      if (command?.revoke_project !== undefined) {
        for (const [key, scope] of tickets) if (scope.project === command.revoke_project) tickets.delete(key);
        return send(200, { revoked: true });
      }
      const project = command?.project_id;
      if (project === undefined) return send(400, "Expected project_id");
      if (tickets.size >= 32) tickets.delete(tickets.keys().next().value);
      const ticket = randomBytes(32).toString("hex");
      tickets.set("Bearer " + ticket, { project, until: now() + 900000 });
      return send(200, { ticket });
    }
    if (req.url !== "/dashboard/view") return send(404, "Not found");
    const scope = tickets.get(authorization);
    if (!scope) return send(401, "Expired or invalid link");
    const input = await readField(req, ["query", "context_query", "graph_query", "session"], 500);
    if (!input) return send(400, "Expected query");
    if (scope.until <= now() || !tickets.has(authorization)) return send(401, "Expired link");
    if (input.session !== undefined) {
      if (input.session === "close") tickets.delete(authorization);
      else if (input.session !== "check") return send(400, "Unknown action");
      return send(200, { ok: true });
    }
    if (input.context_query !== undefined) {
      const [, { context }] = memory.context({ project_id: scope.project, query: input.context_query.trim() }, true);
      if (scope.until <= now() || !tickets.has(authorization)) return send(401, "Expired link");
      return send(200, { machine_id: machine, claims: boardClaims(), results: [], context });
    }
    const query = input.graph_query ?? input.query;
    const [status, found] = await memory.search({ project_id: scope.project || randomUUID(),
      query: query.trim(), limit: input.graph_query !== undefined ? "50" : "10", recent: !query.trim(), explain: "true" });
    if (status !== 200) return send(status, "Search unavailable");
    if (scope.until <= now() || !tickets.has(authorization)) return send(401, "Expired link");
    const results = found.results.filter(m => !m.project_id || m.project_id === scope.project)
      .map(note => {
        const { id, content, project_id, saved_by, created_at, similarity, score, matched = [] } = note;
        const row = { id, content, project_id, saved_by, created_at, similarity, score, matched };
        if (input.graph_query !== undefined) row.links = currentCodingLinks(note, query, now());
        return row;
      });
    return send(200, { machine_id: machine, claims: boardClaims(), results, search_mode: found.search_mode || "keyword" });
  };
}
