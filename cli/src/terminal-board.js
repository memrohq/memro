// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import os from "node:os";
import { emitKeypressEvents } from "node:readline";
import { runtimeEvents } from "./agent-events.js";
import { claimMachine, renderAgents, terminalLabel as clean } from "./board.js";

const tabs = ["Agents", "Feed", "Chat"];
const recipient = /^[\w.:@-]{1,200}$/;
const visible = (c, now) => typeof c?.resource === "string" && c.session_id && !c.released_at &&
  !/^(plans\/|agents\/doctor:)/.test(c.resource) && !(Date.parse(c.expires_at) <= now);

// Keep observed transitions, never a transcript of other agents' conversations.
export class LocalBoard {
  tab = 0;
  offset = 0;
  filter = "";
  mode = "";
  draft = "";
  notice = "";
  feed = [];
  chat = [];
  previous = new Map();
  rows = new Map();
  files = [];
  online = false;

  constructor(agentRows, session) {
    this.agentRows = agentRows;
    this.session = session;
  }

  update(data, now = Date.now()) {
    const claims = data.claims.filter(c => visible(c, now));
    this.rows = this.agentRows(claims, undefined, now);
    for (const c of claims) {
      if (c.resource.startsWith("agents/")) continue;
      const row = this.rows.get(c.session_id);
      if (!row) continue;
      const owner = c.agent && c.agent !== c.session_id ? clean(c.agent) + " · " : "";
      (row.holds ??= []).push("    " + clean(c.resource) + " · " + owner +
        (claimMachine(c) || os.hostname()) + " · expires " + (clean(c.expires_at) || "unknown"));
    }
    this.files = claims.filter(c => !c.resource.startsWith("agents/") && c.lease_id);
    const next = new Map();
    const stamp = new Date(now).toISOString().slice(11, 19);
    const add = line => this.feed.unshift(stamp + "  " + clean(line));
    for (const c of claims) {
      const s = c.status || {};
      const line = c.resource.startsWith("agents/")
        ? [c.session_id, s.state || c.reason, s.repo, s.branch, s.task, s.git_error, s.results?.last_pr?.action, s.results?.last_pr?.url].filter(Boolean).join(" · ")
        : c.session_id + " holds " + c.resource;
      const id = "lease:" + (c.lease_id || c.resource);
      next.set(id, line);
      if (this.previous.get(id) !== line) add(line);
    }
    for (const [id, line] of this.previous) {
      if (id.startsWith("lease:") && !next.has(id)) add("Ended · " + line);
    }
    this.chat = [];
    for (const item of data.intents || []) {
      if (!item.id || typeof item.resource !== "string") continue;
      const to = item.resource.startsWith("inbox/") && item.resource.slice(6);
      const line = clean(item.session_id) + " → " + clean(to || item.resource);
      const id = "intent:" + item.id;
      if (!this.previous.has(id)) add(line);
      next.set(id, line);
      if (to && this.session && [to, item.session_id].includes(this.session)) {
        this.chat.unshift(line + "  " + clean(item.intent));
      }
    }
    this.previous = next;
    this.feed.splice(200);
    this.online = true;
  }

  key(text, name) {
    this.notice = "";
    if (name === "escape") {
      if (!this.mode) this.filter = "";
      this.mode = this.draft = "";
      this.offset = 0;
      return;
    }
    if (this.mode === "confirm") {
      this.mode = this.draft = "";
      if (text === "y" && this.online) return ["release", { lease_id: this.hold.lease_id, status: "abandoned" }];
      return;
    }
    if (this.mode) {
      if (name === "backspace") this.draft = [...this.draft].slice(0, -1).join("");
      else if (name === "tab" && this.mode === "@") {
        const matches = [...this.rows.keys()].filter(s => recipient.test(s) && ("@" + s).startsWith(this.draft));
        if (matches.length === 1) this.draft = "@" + matches[0] + " ";
        else this.notice = matches.join("  ") || "No active match";
      } else if (name === "return") {
        if (this.mode === "/") this.filter = this.draft;
        else if (this.mode === "r") {
          const matches = this.files.filter(c => c.resource === this.draft);
          if (!this.online || matches.length !== 1) { this.notice = "Enter an exact held path"; return; }
          this.hold = matches[0];
          this.mode = "confirm";
          return;
        } else {
          const match = /^@(\S+)\s+(.+)$/u.exec(this.draft.trim());
          if (!this.session) { this.notice = "Set MEMRO_SESSION to send"; return; }
          if (!this.online || !match || !recipient.test(match[1]) || !this.rows.has(match[1])) {
            this.notice = "Use @active-agent message"; return;
          }
          const message = match[2].replace(/^--urgent\s+/, "URGENT: ");
          if (message.length > 2000 || message === "--urgent") { this.notice = "Enter 1–2000 characters"; return; }
          return ["intent", { resource: "inbox/" + match[1], session_id: this.session, intent: message, ttl_seconds: 7200 }];
        }
        this.mode = this.draft = "";
        this.offset = 0;
      } else if (text && !/[\x00-\x1f\x7f-\x9f]/u.test(text) && this.draft.length < 2220) this.draft += text;
      return;
    }
    if (name === "tab") { this.tab = (this.tab + 1) % 3; this.offset = 0; }
    else if (name === "down") this.offset++;
    else if (name === "up") this.offset = Math.max(0, this.offset - 1);
    else if (text === "/" || text === "@" || (text === "r" && !this.tab)) {
      this.mode = text;
      if (text === "@") { this.tab = 2; this.offset = 0; this.draft = "@"; }
    }
  }

  frame(width, height, color = false, now = Date.now()) {
    const clip = s => [...s].slice(0, Math.max(1, width - 1)).join("");
    const matches = s => s.toLowerCase().includes(this.filter.toLowerCase());
    const waiting = row => row.status?.status?.state === "waiting_for_you";
    const lines = [];
    if (this.tab === 0) {
      const rows = [...this.rows].sort(([, a], [, b]) => Number(waiting(b)) - Number(waiting(a)));
      for (const [session, row] of rows) {
        // Keep the release list keyed by the original lease, separate from display text.
        const summary = row.holds ? { ...row, files: [], holdHost: row.holdHost || os.hostname() } : row;
        const card = [renderAgents(new Map([[session, summary]]), now).split("\n\n")[0], ...(row.holds || [])].join("\n");
        if (matches(card)) lines.push(...((waiting(row) ? "! " : "") + card).split("\n"));
      }
    } else lines.push(...(this.tab === 1 ? this.feed : this.chat).filter(matches));
    if (!lines.length) lines.push(this.filter ? "No matches" : ["No active agents", "No activity yet", "Type @ to message an agent"][this.tab]);
    const n = Math.max(1, height - 4);
    this.offset = Math.min(this.offset, Math.max(0, lines.length - n));
    const title = clip("Memro  " + tabs.map((t, i) => this.tab === i ? "[" + t + "]" : t).join("  "));
    const prompt = this.mode === "confirm" ? "Release " + clean(this.hold.resource) + " from " + clean(this.hold.session_id) + "? y/N"
      : this.mode ? ({ "@": "", "/": "/", r: "Release path: " })[this.mode] + clean(this.draft + "▏")
      : "Tab switch  ↑↓ scroll  / filter  @ chat  " + (!this.tab ? "r release  " : "") + "q quit";
    return [color ? "\x1b[1;35m" + title + "\x1b[0m" : title,
      clip((this.online ? "Local" : "Disconnected · stale") + (this.filter ? "  /" + clean(this.filter) : "")),
      ...lines.slice(this.offset, this.offset + n).map(clip), clip(this.notice || (this.mode ? "Esc cancel  Enter apply" : "")),
      clip(prompt)].slice(0, height).join("\r\n");
  }
}

// Pin reads and writes to the verified listener for this terminal session.
export async function terminalBoard({ url, token }, agentRows, session, input = process.stdin, output = process.stdout) {
  const board = new LocalBoard(agentRows, session);
  const controller = new AbortController();
  const { signal } = controller;
  async function request(route, body) {
    const res = await fetch(url + "/coordination/" + route, {
      method: body ? "POST" : "GET", redirect: "error",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
    });
    if (!res.ok) throw Error("Local coordinator unavailable");
    return res.json();
  }
  let busy = false, pending = false, sending = false, pasting = false;
  const draw = () => {
    if (!signal.aborted) output.write("\x1b[H\x1b[2J" + board.frame(output.columns || 80, output.rows || 24, !("NO_COLOR" in process.env)));
  };
  async function refresh() {
    if (busy) { pending = true; return; }
    busy = true;
    try { board.update(await request("active")); }
    catch { board.online = false; }
    finally { busy = false; draw(); }
    if (pending && !signal.aborted) { pending = false; void refresh(); }
  }
  async function stream() {
    try {
      for await (const _ of runtimeEvents({ port: Number(new URL(url).port), token }, signal)) void refresh();
    } catch { /* Older listeners and Blood still serve active snapshots. */ }
  }
  const quit = () => controller.abort();
  async function key(text, k) {
    if ((k.ctrl && k.name === "c") || (!pasting && !board.mode && text === "q")) return quit();
    if (sending) return;
    if (k.name === "paste-start") { pasting = true; return; }
    if (k.name === "paste-end") { pasting = false; return; }
    if (pasting && (!["@", "/", "r"].includes(board.mode) || k.name === "return")) return;
    const action = board.key(text, k.name);
    if (action) {
      sending = true;
      try {
        const reply = await request(...action);
        if (action[0] === "intent" ? !reply.id : !reply.released) throw Error("Missing receipt");
        board.mode = board.draft = "";
        board.notice = action[0] === "intent" ? "Queued" : "Released";
        board.offset = 0;
        void refresh();
      } catch { board.notice = "Could not confirm. Check the board before retrying."; }
      finally { sending = false; }
    }
    draw();
  }
  const raw = input.isRaw;
  // Runtime events cover state changes. Ephemeral inbox entries and file
  // holds have no stream event, so reconcile them with the web board snapshot.
  const timer = setInterval(refresh, 1000);
  try {
    output.write("\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h");
    emitKeypressEvents(input);
    input.setRawMode(true);
    input.on("keypress", key).once("end", quit).resume();
    output.on("resize", draw);
    process.once("SIGTERM", quit).once("SIGINT", quit);
    void refresh();
    void stream();
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  } finally {
    quit();
    clearInterval(timer);
    process.off("SIGTERM", quit).off("SIGINT", quit);
    input.off("keypress", key).off("end", quit).pause();
    output.off("resize", draw);
    input.setRawMode(Boolean(raw));
    output.write("\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l");
  }
}
