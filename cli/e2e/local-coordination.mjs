// Live end-to-end test of local-first coordination (ADR 0038) against a real
// Memro server: three "machines" (separate homes, coordinators and ports) run
// the installed hook, sync to the server, and see each other.
//
//   MEMRO_E2E_API=http://localhost:8081 node cli/e2e/local-coordination.mjs
//
// Exits non-zero on the first failed check. CI runs it in the end-to-end job.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const API = (process.env.MEMRO_E2E_API || "http://localhost:8081").replace(/\/+$/, "");
const SRC = new URL("../src/", import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "memro-e2e-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const check = (ok, what, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${detail ? ` (${detail})` : ""}`);
  if (!ok) failed = true;
};

// --- An agent identity and an API key on the server ---------------------------
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const agentId = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("hex");
async function signed(method, route, body) {
  const raw = body ? JSON.stringify(body) : "";
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.sign(null, Buffer.from(`${ts}\n${method}\n${route}\n${raw}`), privateKey).toString("hex");
  const res = await fetch(API + route, {
    method,
    headers: { "X-Agent-Id": agentId, "X-Timestamp": ts, "X-Signature": sig, "X-Signature-Version": "2", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? raw : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const reg = await fetch(`${API}/identity`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ public_key: agentId }) });
check(reg.ok, "register an agent identity", String(reg.status));
const { json: keyRes } = await signed("POST", "/api-keys", { name: "e2e" });
const apiKey = keyRes.key;
check(!!apiKey, "create an API key");
const cloud = async (route, init = {}) => {
  const res = await fetch(API + route, { ...init, headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...init.headers } });
  return res.json().catch(() => ({}));
};

// --- Two machines -------------------------------------------------------------
function machine(name, port) {
  const home = path.join(root, name);
  const hooks = path.join(home, ".memro", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  fs.copyFileSync(new URL("hook.js", SRC), path.join(hooks, "memro-hook.mjs"));
  fs.copyFileSync(new URL("local.js", SRC), path.join(hooks, "memro-local.mjs"));
  // The installed hook imports these beside itself. Copy the same adapters as
  // clients.installHooks so the e2e exercises the installed layout, not a
  // broken single-file approximation that exits before the coordinator runs.
  for (const module of ["status.js", "workspace.js", "conflicts.js", "plan.js", "home.js"]) {
    const source = new URL(module, SRC);
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(hooks, module));
  }
  fs.writeFileSync(path.join(home, ".memro", "credentials.json"), JSON.stringify({ api_key: apiKey, api_url: API }));
  fs.writeFileSync(path.join(home, ".memro", "local.json"), JSON.stringify({ enabled: true, port }));
  const repo = path.join(home, "repo");
  fs.mkdirSync(repo);
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "git@github.com:e2e/shop.git"], { cwd: repo });
  const env = { ...process.env, HOME: home, USERPROFILE: home, MEMRO_HOOK_WAIT_SECONDS: "0" };
  return {
    home, repo, port,
    edit(session, file) {
      const input = { hook_event_name: "PreToolUse", session_id: session, cwd: repo, tool_name: "Edit", tool_input: { file_path: path.join(repo, file) } };
      const t = Date.now();
      const out = spawnSync(process.execPath, [path.join(hooks, "memro-hook.mjs"), "claude-code"], { input: JSON.stringify(input), env, encoding: "utf8" });
      if (out.error || out.status !== 0) return { ms: Date.now() - t, decision: "hook-error", note: "", reason: out.error?.message || out.stderr || `hook exited ${out.status}` };
      const parsed = out.stdout.trim() ? JSON.parse(out.stdout) : {};
      return { ms: Date.now() - t, decision: parsed.hookSpecificOutput?.permissionDecision, note: parsed.hookSpecificOutput?.additionalContext || "", reason: parsed.hookSpecificOutput?.permissionDecisionReason || "" };
    },
    settings: () => JSON.parse(fs.readFileSync(path.join(home, ".memro", "local.json"), "utf8")),
    async local(route) {
      const { port: p, token } = this.settings();
      return (await fetch(`http://127.0.0.1:${p}${route}`, { headers: { Authorization: `Bearer ${token}` } })).json();
    },
    async localPost(route, body) {
      const { port: p, token } = this.settings();
      const response = await fetch(`http://127.0.0.1:${p}${route}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, json: await response.json().catch(() => ({})) };
    },
    stop() {
      try { process.kill(this.settings().pid); } catch { /* not running */ }
    },
  };
}
const A = machine("machine-a", 47931);
const B = machine("machine-b", 47932);
const C = machine("machine-c", 47933);
const until = async (what, fn, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) if (await fn()) return true;
  return false;
};

try {
  // Machine A: the hook starts the coordinator and claims locally.
  const a1 = A.edit("a1aaaaaa0001", "cart.js");
  check(a1.decision === undefined, "machine A, session 1: edit allowed", `${a1.ms} ms incl. starting the coordinator`);
  const a2 = A.edit("a2aaaaaa0002", "cart.js");
  check(a2.decision === "deny", "machine A, session 2: same file refused (same checkout, strict)", `${a2.ms} ms`);

  // A's claim reaches the server as presence within a sync.
  const synced = await until("A synced", async () => ((await cloud("/coordination/active")).claims || []).some((c) => c.machine && c.resource === "shop/cart.js"));
  check(synced, "machine A's claim shows on the cloud board");

  // Machine B: once B has synced and heard about A, its claim on the same file only warns.
  B.edit("b1bbbbbb0001", "other.js"); // starts B's coordinator
  const heard = await until("B heard about A", async () => ((await B.local("/coordination/active")).claims || []).some((c) => c.machine && c.resource === "shop/cart.js"));
  check(heard, "machine B's coordinator learns machine A's claim");
  const fastMode = await until("B fast mode", async () => (await fetch(`http://127.0.0.1:${B.port}/coordination/status`, { headers: { Authorization: `Bearer ${B.settings().token}` } }).then((r) => r.json()).catch(() => ({}))).mode === "fast");
  check(fastMode, "B switches to fast mode for a peer with the same repo identity");
  const b1 = B.edit("b1bbbbbb0001", "cart.js");
  check(b1.decision === undefined && /on another machine/.test(b1.note), "machine B: same file allowed with a merge-conflict warning (other machine, advisory)", b1.note.slice(0, 80));

  // Events from B reach the server.
  const evented = await until("event synced", async () => ((await cloud("/coordination/events")).events || []).some((e) => e.outcome === "warn" && e.resource === "shop/cart.js"));
  check(evented, "machine B's warning is recorded on the server");

  // A third machine first uses a different repo identity, so it stays in batch
  // mode. Its claim must still reach the board within the 12 s batch bound.
  spawnSync("git", ["remote", "set-url", "origin", "git@github.com:e2e/other.git"], { cwd: C.repo });
  const cStart = C.edit("c1cccccc0001", "start.js");
  await until("C startup claim reaches B", async () => ((await B.local("/coordination/active")).claims || []).some((claim) => claim.machine === C.settings().machine_id && claim.resource === "other/start.js"), 8_000);
  C.edit("c1cccccc0001", "batch-warmup.js");
  const batchStarted = Date.now();
  await C.localPost("/coordination/claim", { resource: "other/batch.js", repo_id: "batch-repo", session_id: "c1cccccc0001" });
  const batchSynced = await until("C batch claim reaches B", async () => ((await B.local("/coordination/active")).claims || []).some((claim) => claim.machine === C.settings().machine_id && claim.resource === "other/batch.js"), 12_000);
  const batchMs = Date.now() - batchStarted;
  check(cStart.decision === undefined && batchSynced, "batch mode delivers a claim within 12 s", `${batchMs} ms`);

  // Switch to the same canonical remote as A and B, warm the presence row, and
  // verify the existing SSE subscription delivers a subsequent claim in fast mode.
  spawnSync("git", ["remote", "set-url", "origin", "git@github.com:e2e/shop.git"], { cwd: C.repo });
  C.edit("c1cccccc0001", "warmup.js");
  const cFast = await until("C fast mode", async () => (await fetch(`http://127.0.0.1:${C.port}/coordination/status`, { headers: { Authorization: `Bearer ${C.settings().token}` } }).then((r) => r.json()).catch(() => ({}))).mode === "fast");
  check(cFast, "machine C enters fast mode after seeing same-repo peers");
  const cStarted = Date.now();
  const cClaim = await C.localPost("/coordination/claim", { resource: "shop/streamed.js", repo_id: "shop-repo", session_id: "c1cccccc0001" });
  const streamed = await until("C claim reaches B", async () => ((await B.local("/coordination/active")).claims || []).some((claim) => claim.machine === C.settings().machine_id && claim.resource === "shop/streamed.js"), 1000);
  const streamMs = Date.now() - cStarted;
  check(cClaim.status === 200 && cClaim.json.granted && streamed && streamMs < 1000, "fast mode delivers a third machine's claim within 1 s", `${streamMs} ms`);

  // Restart: A's claims survive.
  A.stop();
  await sleep(500);
  const a3 = A.edit("a3aaaaaa0003", "cart.js");
  check(a3.decision === "deny", "after restarting A's coordinator, session 1 still holds cart.js");

  // Startup overlap: a claim made through the cloud while A's coordinator was off is taken over.
  A.stop();
  fs.writeFileSync(path.join(A.home, ".memro", "local.json"), JSON.stringify({ ...A.settings(), enabled: false }));
  const viaCloud = A.edit("a4aaaaaa0004", "checkout.js");
  check(viaCloud.decision === undefined, "with local coordination off, a claim goes to the cloud");
  fs.writeFileSync(path.join(A.home, ".memro", "local.json"), JSON.stringify({ ...A.settings(), enabled: true }));
  A.edit("a5aaaaaa0005", "unrelated.js"); // starts the coordinator, which adopts cloud claims
  const adopted = ((await A.local("/coordination/active")).claims || []).some((c) => !c.machine && c.resource === "shop/checkout.js" && c.session_id === "claude-code:a4aaaaaa");
  check(adopted, "on start, A's coordinator takes over its cloud claim");
  const cloudCopy = ((await cloud("/coordination/active")).claims || []).some((c) => !c.machine && c.resource === "shop/checkout.js");
  check(!cloudCopy, "and the cloud copy is released");
} finally {
  A.stop();
  B.stop();
  C.stop();
  await signed("DELETE", `/identity/${agentId}`);
  fs.rmSync(root, { recursive: true, force: true });
}
console.log(failed ? "\nE2E FAILED" : "\nE2E passed");
process.exit(failed ? 1 : 0);
