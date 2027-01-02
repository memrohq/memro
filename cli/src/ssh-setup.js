// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
import { spawnSync } from "./child.js";

const CLIENTS = new Map([
  ["codex", "codex"], ["claude", "claude-code"], ["claude-code", "claude-code"],
  ["cursor", "cursor"], ["antigravity", "antigravity"], ["opencode", "opencode"],
  ["gemini", "gemini-cli"], ["gemini-cli", "gemini-cli"], ["vscode", "vscode"],
  ["windsurf", "windsurf"], ["claude-desktop", "claude-desktop"],
]);

export function sshClient(value) {
  if (!value) return "";
  const client = CLIENTS.get(String(value).toLowerCase());
  if (!client) throw new Error(`Unknown agent "${value}". Choose codex, claude, cursor, antigravity, opencode, gemini, vscode, windsurf or claude-desktop.`);
  return client;
}

export function sshTarget(value) {
  const target = String(value || "");
  if (target.startsWith("-") || !/^(?:[A-Za-z0-9._-]+@)?(?:[A-Za-z0-9._-]+|\[[0-9a-fA-F:.]+\])$/.test(target)) {
    throw new Error("--ssh needs a host or user@host (use your SSH config for ports and other options).");
  }
  return target;
}

function remoteAPI(value) {
  const api = String(value || "").replace(/\/+$/, "");
  let parsed;
  try { parsed = new URL(api); } catch { throw new Error("SSH setup needs a valid API URL."); }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || !/^[A-Za-z0-9:/._~-]+$/.test(api)) {
    throw new Error("SSH setup needs an API URL without credentials, query, fragment or shell characters.");
  }
  return api;
}

export function remoteSetupScript({ api, deviceCode, client }) {
  const payload = JSON.stringify({ api, device_code: deviceCode, client });
  return `const p=${payload};
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  if(typeof fetch!=="function")throw new Error("Node.js 18 or newer is required on the remote machine.");
  let interval=3000, result;
  const deadline=Date.now()+600000;
  while(Date.now()<deadline){
    let response;
    try{response=await fetch(p.api+"/auth/device/token",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({device_code:p.device_code})});}
    catch{await sleep(interval);continue;}
    let data={};try{data=await response.json();}catch{}
    if(response.ok){result=data;break;}
    if(data.error==="authorization_pending"){await sleep(interval);continue;}
    if(data.error==="slow_down"){interval+=2000;await sleep(interval);continue;}
    if(response.status>=500||response.status===429){interval=Math.min(interval*2,30000);await sleep(interval);continue;}
    throw new Error(data.message||data.error||"Device sign-in failed ("+response.status+")");
  }
  if(!result)throw new Error("Device sign-in timed out. Retry SSH setup from your computer.");
  const dir=path.join(os.homedir(),".memro");fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file=path.join(dir,"credentials.json");fs.writeFileSync(file,JSON.stringify({api_url:p.api,mcp_url:result.mcp_url,agent_id:result.agent_id,api_key:result.api_key},null,2)+"\\n",{mode:0o600});
  if(process.platform!=="win32"){fs.chmodSync(dir,0o700);fs.chmodSync(file,0o600);}
  console.log("Memro device credentials saved with owner-only permissions.");
})().catch(error=>{console.error("Memro remote setup failed: "+error.message);process.exitCode=1;});
`;
}

export async function connectSSH(opts, { api, token, requestFn, spawnSyncFn = spawnSync, out = console.log } = {}) {
  const target = sshTarget(opts.sshHost);
  const client = sshClient(opts.sshAgent);
  // parseArgs allows only lite, developer or full, so it is safe in the command.
  const tools = opts.tools ? ` --tools ${opts.tools}` : "";
  if (opts.sshDryRun) {
    out(`Would check Node.js on ${target}, start and approve a short-lived device connection from this machine, then run npx memro-cli connect --yes${client ? ` --client ${client}` : ""}${tools} on the remote host.`);
    return;
  }
  if (!token) throw new Error(`Connect over SSH needs your signed-in person session. Run \`${cliCommand()} login\` on this machine first.`);
  const safeAPI = remoteAPI(api);
  const started = await requestFn(api, "/auth/device/code", { method: "POST", json: { client_name: `Memro on ${target}` } });
  if (!started.ok || !started.data?.device_code || !started.data?.user_code) {
    throw new Error(`Couldn't start remote sign-in: ${started.data?.message || started.status}`);
  }
  const approved = await requestFn(api, "/auth/device/approve", { method: "POST", key: token, json: { user_code: started.data.user_code } });
  if (!approved.ok) throw new Error(`Couldn't approve remote sign-in: ${approved.data?.message || approved.status}`);

  // The remote connect reuses these credentials only when api_url matches its
  // --api exactly, so both use the same cleaned URL (not the server's BaseURL).
  const input = remoteSetupScript({ api: safeAPI, deviceCode: started.data.device_code, client });
  const result = spawnSyncFn("ssh", [target, "node --version && node -"], {
    input, encoding: "utf8", maxBuffer: 2 * 1024 * 1024, timeout: 10 * 60 * 1000,
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (result.error) throw new Error(`Couldn't run OpenSSH: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`Remote device setup on ${target} failed${result.status == null ? "" : ` (ssh exited ${result.status})`}. Check that Node.js and SSH access work.`);
  const remoteCommand = `npx --yes memro-cli connect --yes --api ${safeAPI}${client ? ` --client ${client}` : ""}${tools}`;
  const configured = spawnSyncFn("ssh", [target, remoteCommand], {
    encoding: "utf8", maxBuffer: 2 * 1024 * 1024, timeout: 10 * 60 * 1000,
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (configured.error) throw new Error(`Couldn't run Memro CLI on ${target}: ${configured.error.message}`);
  if (configured.status !== 0) throw new Error(`Memro CLI setup on ${target} failed${configured.status == null ? "" : ` (ssh exited ${configured.status})`}. Check that Node.js and npm are installed.`);
  out(`Memro is connected on ${target}.`);
}
