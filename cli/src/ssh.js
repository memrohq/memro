// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
import { generateKeyPairSync } from "node:crypto";
import { spawn } from "./child.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const markers = ["# BEGIN MEMRO HOSTED WORKSPACES", "# END MEMRO HOSTED WORKSPACES"];

function sshString(value) {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  return Buffer.concat([size, data]);
}

export function ed25519PublicKey(publicKey) {
  const der = publicKey.export({ type: "spki", format: "der" });
  const raw = der.subarray(-32);
  return `ssh-ed25519 ${Buffer.concat([sshString("ssh-ed25519"), sshString(raw)]).toString("base64")} memro-cli`;
}

export function workspaceAlias(id) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id))) throw new Error("Invalid workspace ID");
  return `memro-${id}`;
}

async function apiRequest(api, token, route, method = "GET", body) {
  const response = await fetch(api + route, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await response.json(); } catch { /* status below is enough */ }
  if (!response.ok) throw new Error(data.message || `Memro API returned ${response.status}`);
  return data;
}

function keyPair() {
  const pair = generateKeyPairSync("ed25519");
  return { publicKey: ed25519PublicKey(pair.publicKey), privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }) };
}

async function issue(api, token, workspace, destination) {
  const pair = keyPair();
  const result = await apiRequest(api, token, `/workspaces/${encodeURIComponent(workspace.id)}/ssh/certificate`, "POST", { public_key: pair.publicKey });
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const privatePath = `${destination}.key`;
  const certificatePath = `${destination}-cert.pub`;
  fs.writeFileSync(privatePath, pair.privateKey, { mode: 0o600 });
  fs.writeFileSync(certificatePath, `${result.certificate}\n`, { mode: 0o600 });
  if (process.platform !== "win32") { fs.chmodSync(privatePath, 0o600); fs.chmodSync(certificatePath, 0o600); }
  return { privatePath, certificatePath, principal: result.principal };
}

export function sshConfigBlock(workspace, identityPath) {
  const alias = workspaceAlias(workspace.id);
  const quoted = (value) => `"${value.replaceAll('"', '\\"')}"`;
  const sshPath = (value) => value.replaceAll("\\", "/");
  return [
    `Host ${alias}`,
    `  HostName ${alias}`,
    "  User memro",
    `  HostKeyAlias ${alias}`,
    `  IdentityFile ${quoted(sshPath(`${identityPath}.key`))}`,
    `  CertificateFile ${quoted(sshPath(`${identityPath}-cert.pub`))}`,
    "  IdentitiesOnly yes",
    "  ProxyCommand npx --yes memro-cli ssh --proxy %h",
  ].join("\n");
}

function writeConfig(blocks) {
  const sshDir = path.join(os.homedir(), ".ssh");
  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  const config = path.join(sshDir, "config");
  const old = fs.existsSync(config) ? fs.readFileSync(config, "utf8") : "";
  const start = old.indexOf(markers[0]);
  const end = old.indexOf(markers[1]);
  let clean = old;
  if (start >= 0 && end >= start) clean = `${old.slice(0, start)}${old.slice(end + markers[1].length)}`;
  const managed = `${markers[0]}\n${blocks.join("\n\n")}\n${markers[1]}`;
  fs.writeFileSync(config, `${clean.trimEnd()}${clean.trim() ? "\n\n" : ""}${managed}\n`, { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(config, 0o600);
  return config;
}

function proxyURL(api, workspaceID) {
  const url = new URL(api);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  else throw new Error("Memro API must use HTTP(S)");
  url.pathname = `${url.pathname.replace(/\/$/, "")}/workspaces/${encodeURIComponent(workspaceID)}/ssh`;
  url.search = "";
  return url.toString();
}

export function proxyWorkspaceID(host) {
  const prefix = "memro-";
  if (!String(host).startsWith(prefix)) throw new Error("Expected a memro-<workspace-id> host");
  const id = String(host).slice(prefix.length);
  workspaceAlias(id);
  return id;
}

async function runProxy(api, token, host) {
  const workspaceID = proxyWorkspaceID(host);
  // Loaded here so the CLI's other commands keep working without dependencies installed.
  const { default: WebSocket } = await import("ws");
  const socket = new WebSocket(proxyURL(api, workspaceID), { headers: { Authorization: `Bearer ${token}` }, maxPayload: 64 << 10 });
  let ready = false;
  let closed = false;
  const send = (buffer) => {
    for (let offset = 0; offset < buffer.length; offset += 24 << 10) {
      socket.send(JSON.stringify({ type: "ssh_input", data: buffer.subarray(offset, offset + (24 << 10)).toString("base64") }));
    }
  };
  socket.on("open", () => {});
  socket.on("message", (raw) => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { socket.close(); process.stderr.write("Memro SSH tunnel returned an invalid frame\n"); return; }
    if (message.type === "ssh_ready") {
      ready = true;
      process.stdin.resume();
    } else if (message.type === "ssh_output") {
      process.stdout.write(Buffer.from(message.data || "", "base64"));
    } else if (message.type === "ssh_error") {
      process.stderr.write(`${message.error || "Memro workspace SSH failed"}\n`);
      socket.close();
    } else if (message.type === "ssh_exit") socket.close();
  });
  socket.on("error", () => {
    if (!closed) process.stderr.write("Could not connect to the Memro workspace SSH tunnel\n");
    process.exitCode = 1;
  });
  socket.on("close", () => {
    closed = true;
    process.stdin.pause();
    process.exitCode ??= ready ? 0 : 1;
  });
  process.stdin.pause();
  process.stdin.on("data", send);
  process.stdin.on("end", () => { if (socket.readyState === WebSocket.OPEN) socket.close(); });
  await new Promise((resolve) => process.once("exit", resolve));
}

function workspaceMatch(workspaces, nameOrID) {
  const query = String(nameOrID || "").trim();
  return workspaces.find((workspace) => workspace.id === query || workspace.name.toLowerCase() === query.toLowerCase());
}

export async function sshCommand(opts, { api, token }) {
  if (opts.sshProxy) {
    const host = opts.args[0];
    if (!host) throw new Error("SSH proxy needs a memro-<workspace-id> host");
    return runProxy(api, token, host);
  }
  const data = await apiRequest(api, token, "/workspaces");
  const workspaces = Array.isArray(data) ? data : (Array.isArray(data.workspaces) ? data.workspaces : []);
  if (opts.sshConfig) {
    const directory = path.join(os.homedir(), ".memro", "ssh");
    fs.rmSync(directory, { recursive: true, force: true });
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const blocks = [];
    for (const workspace of workspaces) {
      workspaceAlias(workspace.id); // the id becomes a file name: check it first
      const identity = path.join(directory, workspace.id);
      await issue(api, token, workspace, identity);
      blocks.push(sshConfigBlock(workspace, identity));
    }
    const config = writeConfig(blocks);
    console.log(`Added ${blocks.length} hosted workspace(s) to ${config}. Certificates expire in one hour; run \`${cliCommand()} ssh --config\` to refresh.`);
    return;
  }
  const workspace = workspaceMatch(workspaces, opts.args[0]);
  if (!workspace) throw new Error("Workspace not found. Pass its name or ID from the Memro workspace list.");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "memro-ssh-"));
  workspaceAlias(workspace.id);
  const identity = path.join(temp, workspace.id);
  try {
    await issue(api, token, workspace, identity);
    const alias = workspaceAlias(workspace.id);
    const args = ["-i", `${identity}.key`, "-o", `CertificateFile=${identity}-cert.pub`, "-o", "IdentitiesOnly=yes", "-o", `HostKeyAlias=${alias}`, "-o", `ProxyCommand=npx --yes memro-cli ssh --proxy %h`, "memro@" + alias];
    const child = spawn("ssh", args, { stdio: "inherit" });
    const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (status) => resolve(status ?? 1)); });
    process.exitCode = code;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
