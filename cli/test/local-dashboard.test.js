// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { execFile, spawn, spawnSync } from "../src/child.js";
import { setTimeout as sleep } from "node:timers/promises";
import { coordinatorHome, stopCoordinator } from "../test-support/coordinator.js";
import { serve, readLocal } from "../src/local.js";

async function start(t, binary) {
  // node:test after hooks run in registration order. Windows cannot
  // remove the temporary directory while SQLite holds the database open.
  let node, child;
  t.after(async () => {
    node?.close();
    await stopCoordinator(child);
  });
  const home = coordinatorHome(t, "local-board-");
  const dir = path.join(home, ".memro");
  if (!binary) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "credentials.json"), '{"mode":"local"}');
    node = await serve({ port: 0, cloud: null });
    return node;
  }
  // Standalone launchers such as launchd supply neither HOSTNAME nor COMPUTERNAME.
  const env = { PATH: "", SystemRoot: process.env.SystemRoot,
    HOME: home, USERPROFILE: home, MEMRO_HOME: home, MEMRO_LOCAL_PORT: "0" };
  assert.equal(spawnSync(binary, ["--init"], { cwd: home, env, timeout: 10000 }).status, 0);
  child = spawn(binary, ["--offline"], { cwd: home, env, stdio: "ignore" });
  for (let i = 0; i < 200; i++) {
    const cfg = readLocal();
    if (cfg.pid === child.pid && cfg.port) return cfg;
    await sleep(50);
  }
  assert.fail("Blood coordinator failed to start");
}

// Use http.request so a test Host header reaches the server unchanged.
function client(port) {
  assert.ok(port > 0 && port !== 47817);
  return (route, token, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: route, method: body ? "POST" : "GET",
      headers: { ...(token && { Authorization: "Bearer " + token }), ...(body && { "Content-Type": "application/json" }), ...headers },
      signal: AbortSignal.timeout(5000) }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ code: res.statusCode, text, headers: res.headers }));
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

const engines = [["Node", null]];
if (process.env.MEMRO_DASHBOARD_BLOOD_BINARY) engines.push(["Blood", process.env.MEMRO_DASHBOARD_BLOOD_BINARY]);
for (const [name,binary] of engines) test(name + " offline dashboard is scoped, read-only and same-origin", async t => {
  const { port, token } = await start(t, binary);
  const request = client(port);
  const shell = await request("/dashboard");
  assert.equal(shell.code, 200);
  assert.match(shell.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.ok(!shell.text.includes(token));
  const view = "/dashboard/view", mint = "/dashboard/ticket";
  const scope = { project_id: "shop" }, query = { query: "checkout" };
  const foreign = { Origin: "https://unrelated.example" };
  for (const headers of [foreign, { Origin: "null" }, { Host: "example.com:" + port }, { "Sec-Fetch-Site": "cross-site" }]) {
    assert.equal((await request(mint, token, scope, headers)).code, 403);
  }
  assert.equal((await request(mint, null, scope)).code, 401);
  const issued = await request(mint, token, scope);
  assert.equal(issued.code, 200);
  const { ticket } = JSON.parse(issued.text);
  assert.match(ticket, /^[a-f0-9]{64}$/);
  assert.notEqual(ticket, token);
  for (const bad of [token, null, ticket+"x"]) assert.equal((await request(view, bad, query)).code, 401);
  for (const headers of [foreign, { Origin: "null" }, { Host: "localhost:" + port }, { "Sec-Fetch-Site": "cross-site" }]) {
    const denied = await request(view, ticket, query, headers);
    assert.equal(denied.code, 403);
    assert.equal(denied.headers["access-control-allow-origin"], undefined);
  }
  assert.equal((await request("/memory", ticket, { content: "write" })).code, 401);
  assert.equal((await request("/coordination/active", ticket)).code, 401);
  for (const [project_id,content] of [["shop","Checkout runs nightly."],["other","Checkout belongs elsewhere."],["","Checkout uses UTC."]]) {
    assert.ok((await request("/memory",token,{ project_id,content })).code < 300);
  }
  const held = await request("/coordination/claim",token,{ session_id:"agent-a", resource:"shop/checkout.ts", intent:"private reason" });
  assert.ok(JSON.parse(held.text).granted);
  const bare = await request("/coordination/claim",token,{ session_id:"agent-c",resource:"shop/bare.ts",
    status:{ tool:"unrelated file status" } });
  assert.ok(JSON.parse(bare.text).granted);
  // Presence can arrive after the file claim. The tool belongs to the
  // matching live session, never to a file's arbitrary status or intent.
  for (const [session_id,tool] of [["agent-a","codex"],["agent-b","claude-code"]]) {
    const presence = await request("/coordination/claim",token,{ session_id,resource:"agents/"+session_id,
      status:{ tool,state:"working",summary:"private status",machine:"private hostname" } });
    assert.ok(JSON.parse(presence.text).granted);
  }
  const result = await request(view,ticket,query,{ Origin:"http://127.0.0.1:"+port });
  assert.equal(result.code, 200);
  assert.equal(result.headers["cache-control"],"no-store");
  assert.doesNotMatch(result.text,/elsewhere|private reason|private status|private hostname|lease_id/);
  const data = JSON.parse(result.text);
  assert.ok(data.machine_id);
  assert.equal(data.claims[0].session_id,"agent-a");
  assert.equal(data.claims[0].resource,"shop/checkout.ts");
  assert.equal(data.claims[0].holder,"codex");
  assert.equal(data.claims.find(c=>c.session_id==="agent-b").holder,"claude-code");
  assert.equal(data.claims.find(c=>c.session_id==="agent-c").holder,"Local agent");
  assert.ok(Date.parse(data.claims[0].expires_at) > 0);
  assert.equal(data.results.length,2);
  assert.deepEqual(data.results[0].matched, ["checkout"]);
  assert.equal(data.results[0].similarity,1);
  assert.ok(data.results[0].score > 0);
  const recent = await request(view,ticket,{query:""});
  assert.equal(JSON.parse(recent.text).results.length,2);
  const outside = JSON.parse((await request(mint,token,{project_id:""})).text).ticket;
  assert.equal(JSON.parse((await request(view,outside,query)).text).results.length,1);
  const second = JSON.parse((await request(mint,token,scope)).text).ticket;
  const ping = key => request(view,key,{session:"check"});
  assert.equal((await request(view,ticket,{session:"close",query:""})).code,400);
  assert.equal((await request(mint,ticket,{revoke_project:"shop"})).code,401);
  assert.equal((await request(view,ticket,{session:"close"})).code,200);
  assert.equal((await ping(ticket)).code,401);
  assert.equal((await ping(second)).code,200);
  assert.equal((await request(mint,token,{revoke_project:"shop"},foreign)).code,403);
  assert.equal((await request(mint,token,{revoke_project:"shop"})).code,200);
  assert.equal((await ping(second)).code,401);
  assert.equal((await ping(outside)).code,200);
  assert.equal((await request("/coordination/active", token)).code,200);
  const reopened = JSON.parse((await request(mint,token,scope)).text).ticket;
  assert.equal((await ping(reopened)).code,200);
});

for (const [name,binary] of engines) test(name + " graph is opt-in and cites only the project's visible notes", async t => {
  const { port, token } = await start(t, binary);
  const request = client(port);
  const view = "/dashboard/view", query = "Checkout";
  const content = "Claude Code implemented Checkout.\nCheckout depends on src/Pay.ts.\n" +
    "Checkout might use Legacy\nCheckout assigned to Codex\nCheckout uses X and Y\n#92 affects Checkout.";
  const put = async (project_id, text) => {
    const response = await request("/memory", token, { project_id, content: text });
    assert.equal(response.code, 200);
    return JSON.parse(response.text).id;
  };
  const id = await put("shop", content);
  await put("other", "Checkout uses PrivateCanary");
  const {ticket} = JSON.parse((await request("/dashboard/ticket",token,{project_id:"shop"})).text);
  const before = JSON.parse((await request(view,ticket,{query})).text);
  assert.equal(before.results.length, 1);
  assert.equal(before.results[0].links, undefined);
  assert.equal((await request(view,ticket,{graph_query:query, context_query:query})).code, 400);
  assert.equal((await request(view,token,{graph_query:query})).code, 401);
  const response = await request(view,ticket,{graph_query:query});
  assert.equal(response.code, 200);
  assert.doesNotMatch(response.text,/PrivateCanary/);
  const page = JSON.parse(response.text);
  assert.equal(page.results.length, 1);
  assert.equal(page.results[0].id, id);
  assert.deepEqual(page.results[0].links, [
    {from:"Checkout", relation:"implemented_by", to:"Claude Code", line:"1"},
    {from:"Checkout", relation:"depends_on", to:"src/Pay.ts", line:"2"},
    {from:"Checkout", relation:"assigned_to", to:"Codex", line:"4"},
    {from:"#92", relation:"affects", to:"Checkout", line:"6"},
  ]);
  assert.deepEqual(page.claims, []);
  assert.deepEqual(JSON.parse((await request(view,ticket,{query})).text).results, before.results);
  // A prior-choice query can intentionally return a superseded source
  // without a status field. Its links must not look current.
  await put("shop", "Replaces " + id + ": Checkout uses NewGateway.");
  const history = await request(view,ticket,{graph_query:"What did we use before for Checkout?"});
  assert.equal(history.code, 200);
  const previous = JSON.parse(history.text).results;
  assert.equal(previous[0].id, id);
  assert.deepEqual(previous[0].links, []);
});

for (const [name,binary] of engines) test(name + " board previews only context full MCP would send", async t => {
  const { port, token } = await start(t, binary);
  const request = client(port);
  const file = path.join(process.env.MEMRO_HOME, ".memro", "context-policy.json");
  const policy = { project: "shop", audience: "public", labels: {} };
  async function save(content, label = "public", project_id = "shop") {
    const response = await request("/memory", token, { project_id, content });
    assert.equal(response.code, 200);
    const { id } = JSON.parse(response.text);
    policy.labels[id] = label;
    return { id, content };
  }
  const visible = await save("Memro graph uses violet.");
  await save("Memro video private-canary");
  await save("Memro graph private-canary", "private");
  await save("Memro graph constraint-canary", "constraint");
  await save("Memro graph scope-canary", "public", "other");
  await save("Memro graph stale-canary", "stale");
  await save("Memro graph budget-canary " + "x".repeat(1300));
  await request("/coordination/claim", token, { session_id:"agent", resource:"shop/file" });
  const ticket = async project_id => JSON.parse((await request("/dashboard/ticket", token, { project_id })).text).ticket;
  const key = await ticket("shop");
  const view = "/dashboard/view", query = "Memro graph";
  async function preview(context_query = query, bearer = key) {
    const res = await request(view, bearer, { context_query });
    assert.equal(res.code, 200);
    assert.doesNotMatch(res.text, /canary|policy\.json/);
    const data = JSON.parse(res.text);
    assert.deepEqual(data.results, []);
    assert.equal(data.claims[0].resource, "shop/file");
    return data.context;
  }
  assert.equal(await preview(), null);
  fs.writeFileSync(file, JSON.stringify(policy));
  assert.equal((await request(view,key,{query,context_query:query})).code, 400);
  assert.equal((await request(view,key,{context_query:query},{Origin:"https://example.org"})).code, 403);
  assert.equal((await request(view,token,{context_query:query})).code, 401);
  assert.equal(await preview(query, await ticket("other")), null);
  assert.equal(await preview(""), null);
  assert.deepEqual(await preview(), {
    results: [visible], omitted: { unrelated: 1, negated: 0, duplicate: 0, limited: 1 },
  });
  const negative = await preview("Do not use Memro graph");
  assert.deepEqual(negative.results, []);
  assert.equal(negative.omitted.negated, 3);
  fs.writeFileSync(file, "{");
  assert.equal(await preview(), null);
  const ordinary = JSON.parse((await request(view,key,{query})).text);
  assert.equal("context" in ordinary, false);
  assert.ok(ordinary.results.some(note => note.content.includes("private-canary")));
});

test("viewing the Node dashboard leaves handoff cleanup to the coordinator", async t => {
  // Freeze the conflict monitor's scheduled active scan, which legitimately
  // runs cleanup on its own. Only the dashboard should read during this test.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { port, token, coordinator } = await start(t, null);
  const request = client(port);
  const sent = await request("/coordination/handoff", token, {resource:"shop/job",summary:"pending"});
  assert.equal(sent.code,200);
  const future = Date.now() + 31 * 86400000;
  t.mock.method(Date, "now", () => future);
  const { ticket } = JSON.parse((await request("/dashboard/ticket", token, { project_id:"shop" })).text);
  assert.equal((await request("/dashboard/view", ticket, {query:""})).code,200);
  assert.equal(coordinator.snapshot().handoffs.length,1);
  coordinator.routes["GET /coordination/active"]();
  assert.equal(coordinator.snapshot().handoffs.length,0);
});

test("terminal explanations use actual matching terms and don't change ordinary recall", async t => {
  const { port, token } = await start(t, null);
  const request = client(port);
  await request("/memory", token, { content: "Checkout previews are enabled." });
  const regular = JSON.parse((await request("/search?query=checkout", token)).text).results;
  const explained = JSON.parse((await request("/search?query=checkout&explain=true", token)).text).results;
  assert.deepEqual(explained[0].matched, ["checkout"]);
  assert.ok(explained[0].score > 0);
  assert.deepEqual(explained.map(({ matched, score, ...row }) => row), regular);
  const { promisify } = await import("node:util");
  const { fileURLToPath } = await import("node:url");
  const run = (...args) => promisify(execFile)(process.execPath, [
    fileURLToPath(new URL("../bin/memro.js", import.meta.url)), ...args,
  ], { cwd: process.env.MEMRO_HOME, env: { ...process.env, MEMRO_LOCAL_PORT: String(port), MEMRO_KEYCHAIN: "off" },
    timeout: 15000 });
  assert.match(await run("recall", "--why", "checkout"), /matched checkout.*similarity.*score/);
  assert.match(await run("recall", "--why", "--token-budget", "16", "checkout"), /1 omitted/);
  assert.doesNotMatch(await run("recall", "checkout"), /matched checkout/);
  await request("/memory", token, { content: "Cart depends on Billing." });
  assert.match(await run("recall", "--graph", "Cart"), /Cart → depends_on → Billing · memory .+ · line 1/);
  assert.doesNotMatch(await run("recall", "Cart"), /depends_on/);
  assert.doesNotMatch(await run("recall", "--graph", "--token-budget", "16", "Cart"), /depends_on/);
  const link = await run("board", "--web");
  assert.ok(link.includes("http://127.0.0.1:" + port + "/dashboard#"));
  assert.ok(!link.includes(token));
  const ticket = link.trim().split("#").at(-1);
  assert.match(await run("board","--web","--stop"),/revoked/);
  assert.equal((await request("/dashboard/view",ticket,{query:""})).code,401);
  assert.match(await run("recall","checkout"),/Checkout previews/);
  await assert.rejects(run("board","--stop"),/--web/);
});

test("ticket expiration and malformed input never expose the underlying coordinator", async t => {
  const { dashboard } = await import("../src/local-dashboard.js");
  let now = 100;
  const handler = dashboard({ token: "test-only", now: () => now });
  const server = http.createServer((req, res) => handler(req, res, (code, data) => {
    res.writeHead(code);
    res.end(JSON.stringify(data));
  }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const request = client(server.address().port);
  const issue = data => request("/dashboard/ticket","test-only",data);
  assert.equal((await issue({ project_id: "shop", extra: true })).code,400);
  const { ticket } = JSON.parse((await issue({ project_id: "shop" })).text);
  assert.equal((await request("/dashboard/view", ticket, { query: "", project_id: "other" })).code,400);
  now += 900000;
  assert.equal((await request("/dashboard/view", ticket, { query: "" })).code,401);
});

for (const [name,binary] of engines) test(name + " agent-supplied source and link travel together through local MCP", async t => {
  const { port, token } = await start(t, binary);
  const request = client(port);
  const home = process.env.MEMRO_HOME;
  const args = binary ? ["--mcp"] : ["--input-type=module","-e",
    'import { serveMCP } from ' + JSON.stringify(new URL("../src/mcp-local.js", import.meta.url).href) + '; await serveMCP()'];
  const content = "Source: src/cart.ts:42 at abc123";
  const relationship = "Cart depends on Billing.";
  const inputs = [
    { content, relationship },
    { content: "No provenance", relationship },
    { content, relationship: "Cart depends on Billing or Orders." },
    { content, relationship: "Cart assigned to Codex." },
    { content, relationship: "Cart replaces Orders." },
    { content, relationship: "Cart depends on Cart." },
    { content, relationship: relationship + "\nCart uses Tax." },
    { content: "Source: " + "a".repeat(9990), relationship },
    { content: "Source: token=synthetic12345", relationship },
    { content: "Source: ```", relationship },
  ];
  const messages = [{ method:"tools/list" }, ...inputs.map(fields => ({ method:"tools/call",
    params:{ name:"remember", arguments:{ ...fields, project_id:"shop",holder_session:"codex:1234abcd" } } }))];
  const lines = await new Promise((resolve,reject) => {
    const child = execFile(binary || process.execPath,args,{ cwd:home, timeout:12000, env:{
      HOME:home, USERPROFILE:home, MEMRO_HOME:home, MEMRO_LOCAL_PORT:String(port), MEMRO_KEYCHAIN:"off",
      PATH:"", SystemRoot:process.env.SystemRoot,
    } }, (err,out) => err ? reject(err) : resolve(out));
    child.stdin.end(messages.map((m,id)=>JSON.stringify({jsonrpc:"2.0",id,...m})).join("\n")+"\n");
  });
  const [list, ok, ...bad] = lines.trim().split("\n").map(s => JSON.parse(s).result);
  assert.equal(list.tools[0].inputSchema.properties.relationship.maxLength,280);
  const id = JSON.parse(ok.content[0].text).id;
  assert.ok(id);
  assert.equal(bad.length,inputs.length-1);
  for (const failed of bad) assert.equal(failed.isError,true);
  const { ticket } = JSON.parse((await request("/dashboard/ticket",token,{project_id:"shop"})).text);
  const view = JSON.parse((await request("/dashboard/view",ticket,{graph_query:""})).text);
  assert.equal(view.results.length,1);
  assert.equal(view.results[0].id,id);
  assert.equal(view.results[0].content,content+"\n"+relationship);
  assert.equal(view.results[0].saved_by,"codex:1234abcd");
  assert.deepEqual(view.results[0].links,[{from:"Cart",to:"Billing",relation:"depends_on",line:"2"}]);
  assert.deepEqual(view.claims,[]);
});

for (const [name,binary] of engines) test(name + " claim_task and get_active_work name the same live holder", async t => {
  const { port, token } = await start(t, binary);
  const request = client(port);
  const home = process.env.MEMRO_HOME;
  const owner = "codex:owner", file = "shop/item.js";
  const claim = async (resource, status) => {
    const result = await request("/coordination/claim", token, { session_id:owner, resource, status });
    assert.ok(JSON.parse(result.text).granted);
  };
  // The file can precede the presence lease. Its own status cannot name the holder.
  await claim(file, { tool:"wrong" });
  const check = async expected => {
    const calls = [
      ["claim_task", { resource:file, intent:"Review", holder_session:"codex:reviewer" }],
      ["get_active_work", {}],
    ].map(([name,args],id) => JSON.stringify({ jsonrpc:"2.0", id, method:"tools/call", params:{ name, arguments:args } }));
    const args = binary ? ["--mcp"] : ["--input-type=module","-e",
      'import { serveMCP } from ' + JSON.stringify(new URL("../src/mcp-local.js", import.meta.url).href) + '; await serveMCP()'];
    const text = await new Promise((resolve,reject) => {
      const child = execFile(binary || process.execPath,args,{ cwd:home, timeout:10000, env:{
        HOME:home, USERPROFILE:home, MEMRO_HOME:home, MEMRO_LOCAL_PORT:String(port), MEMRO_KEYCHAIN:"off",
        PATH:"", SystemRoot:process.env.SystemRoot,
      } }, (err,out) => err ? reject(err) : resolve(out));
      child.stdin.end(calls.join("\n")+"\n");
    });
    const [denied,active] = text.trim().split("\n").map(line => JSON.parse(JSON.parse(line).result.content[0].text));
    assert.equal(denied.granted,false);
    assert.equal(denied.holder_session,owner);
    assert.equal(denied.holder,expected);
    const held = active.claims.find(c => c.resource === file);
    assert.equal(held.holder,expected);
    assert.equal(held.session_id,owner);
    assert.equal(held.agent,"local");
  };
  await check("Local agent");
  await claim("agents/"+owner, { tool:"  ", machine:"review-laptop.example" });
  await check("Local agent");
  await claim("agents/"+owner, { tool:"Codex", machine:os.hostname() });
  await check("Codex");
  await claim("agents/"+owner, { tool:"Codex", machine:"review-laptop.example" });
  await check("Codex on review-laptop.example");
  const release = await request("/coordination/release", token, { resource:"agents/"+owner, session_id:owner });
  assert.ok(JSON.parse(release.text).released);
  await check("Local agent");
});
