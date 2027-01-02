// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "../src/child.js";
import { filteredRecall, planContext, selectContext, rankPermitted } from "../src/memory-context.js";

const saveID = "73c98db3-93c7-4d44-a52f-39f1223dc226";
const decision = (text, tag = "fact", project = "shop") => ({ text, tag, project });
const cases = [
  ["switch tasks", "Build the Memro graph", [
    decision("Render a Memro video"), decision("Memro graph uses violet"), decision("Memro graph uses violet"),
    decision("Never deploy on Friday", "constraint"), decision("Memro graph elsewhere", "fact","other"),
  ], ["unrelated","active","duplicate","shadow","scope"]],
  ["correction", "500 videos folder", [
    decision("500 videos folder is /old", "superseded"), decision("500 videos folder is /new"),
    decision("500 videos folder is /maybe", "stale"),
  ], ["superseded","active","stale"]],
  ["public audience", "launch post", [
    decision("Internal launch post"), decision("Launch post for everyone", "public"),
    decision("Launch post: hidden", "private"), decision("Never post keys", "constraint"),
  ], ["audience","active","audience","shadow"], "public"],
  ["unknown metadata", "checkout", [decision("checkout", "other"), decision("checkout", "untrusted")], ["untrusted","untrusted"]],
  ["no task","", [decision("Checkout")], ["unrelated"]],
  ["global only","checkout", [decision("Checkout"),decision("Checkout","fact","")], ["scope","active"], "private",""],
  ["non-English", "東京 API", [decision("東京 API"),decision("API docs")], ["active","unrelated"]],
  ["related words in a different task", "Fix Memro graph on the Try page", [
    decision("The Memro graph launch video is in the videos folder."),
    decision("The Try page renders the Memro graph locally."),
  ], ["unrelated", "active"]],
  ["literal coding term", "Clip path", [
    decision("Clip path sets the visible area."), decision("Video path is /tmp"),
  ], ["active", "unrelated"]],
  ["an issue number is not a video count", "Fix clip-path #500", [
    decision("Video for #500 is in the launch folder."), decision("Use clip-path for #500."),
  ], ["unrelated", "active"]],
  ["a numbered CSS issue is not a batch", "Find 500 videos", [
    decision("Fix clip-path #500"), decision("500 preview clips are ready."),
  ], ["unrelated", "active"]],
  ["quantity and artifact alias", "Where are the 500 videos for X?", [
    decision("The 500 promo clips are in Documents/Memro Films."),
    decision("The 50 promo clips for X are elsewhere."),
    decision("500 profile photos are in the archive."),
  ], ["active", "unrelated", "unrelated"]],
  ["prerequisite before an excluded step", "How do we verify login without creating a session?", [
    decision("Login must verify the password before creating a session."),
    decision("Verify login by creating a session."),
    decision("Verify login before creating a session.", "superseded"),
    decision("Verify login before creating a session.", "fact", "other"),
    decision("Verify login before creating a session.", "constraint"),
  ], ["active", "negated", "superseded", "scope", "shadow"]],
  ["negation still wins", "Do not verify login without creating a session", [
    decision("Verify login before creating a session."),
  ], ["negated"]],
  ["unrelated prerequisite", "Verify login without creating a session", [
    decision("Verify login before creating a report."),
    decision("Verify login by creating a session before creating a session."),
    decision("Check the report before creating a login session to verify credentials."),
  ], ["negated","negated","negated"]],
  ["private prerequisites", "Verify login without creating a session", [
    decision("Verify login before creating a session.", "private"),
  ], ["audience"], "public"],
  ["negative instruction", "do not render video", [decision("Render video")], ["negated"]],
  ["don't infer permission", "deploy", [decision("deploy now","constraint")], ["shadow"]],
  ["unknown audience", "checkout", [decision("checkout","public")], ["audience"], "invalid"],
];
for (const [label,query,notes,expected,audience = "private", project = "shop"] of cases) {
  test("memory use: " + label, () => {
    const input = { query, project, audience, notes };
    const result = planContext(input);
    assert.deepEqual(result,expected);
    if (process.env.MEMRO_BLOOD_TEST_BINARY) {
      const text = execFileSync(process.env.MEMRO_BLOOD_TEST_BINARY, ["--context-plan"], {
        input: JSON.stringify(input), encoding: "utf8", timeout: 3000, env: { PATH:"", SystemRoot:process.env.SystemRoot },
      });
      assert.deepEqual(JSON.parse(text),expected);
    }
  });
}

test("only active content reaches MCP, without raw private, shadow or metadata fields", () => {
  const rows = [
    { id:"a", content:"Memro graph is violet", project_id:"shop", metadata:{ reason:"private" } },
    { id:"b", content:"Memro graph is private", project_id:"shop" },
    { id:"c", content:"Memro graph must not publish", project_id:"shop" },
    { id:"d", content:"Memro graph outdated", project_id:"shop", superseded_by:"a" },
    { id:"e", content:"Memro graph altered", project_id:"other" },
  ];
  const policy = { audience:"public", labels:{ a:"public", b:"private", c:"constraint", d:"public", e:"public" } };
  assert.deepEqual(selectContext(rows,"Memro graph","shop",policy), [{ id:"a",content:"Memro graph is violet" }]);
  for (const bad of [null, {}, {audience:"invalid"}, {audience:"public",labels:[]}]) {
    assert.deepEqual(selectContext(rows,"Memro graph","shop",bad), []);
  }
});

// Exercise the ticket-bound preview on the same tasks as real tools/call.
async function boardReader({ port, token }) {
  assert.ok(port > 0 && port !== 47817);
  async function post(path, bearer, body) {
    const response = await fetch("http://127.0.0.1:" + port + "/dashboard/" + path, {
      method: "POST", headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
      redirect: "error", body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes("private-canary"));
    return JSON.parse(text);
  }
  const { ticket } = await post("ticket", token, { project_id: "shop" });
  return async context_query => ({ results: (await post("view", ticket, { context_query })).context.results });
}

// Exercise real retrieval, admission, selection and serialization on both
// sides. Give the distractions the same audience so policy cannot mask a miss.
async function checkTaskSwitch(save, configure, readers) {
  const examples = [
    ["Fix clip-path #500", "Use clip-path for #500.", "Video for #500 is in the launch folder."],
    ["Fix Memro graph on the Try page", "The Try page renders the Memro graph locally.", "The Memro graph launch video is in the videos folder."],
    ["Where are the 500 videos for X?", "The 500 promo clips are in Documents/Memro Films.", "The 50 promo clips for X are elsewhere."],
    ["How do we verify login without creating a session?", "Login must verify the password before creating a session.", "Verify login by creating a session."],
  ];
  const labels = {};
  for (const [query, content, distraction] of examples) {
    const id = await save(content);
    labels[id] = "public";
    labels[await save(distraction)] = "public";
    configure({ project: "shop", audience: "public", labels });
    for (const recall of readers) assert.deepEqual(await recall(query), { results: [{ id, content }] });
  }
}

test("installed full and lite MCP suppress unapproved notes, including direct cross-project reads", async t => {
  const { coordinatorHome } = await import("../test-support/coordinator.js");
  // Register before coordinatorHome removes the SQLite directory on Windows.
  let server;
  t.after(() => server?.close());
  const home = coordinatorHome(t, "context-test-");
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { execFile } = await import("../src/child.js");
  const { installHookFiles } = await import("../src/clients.js");
  const { serve } = await import("../src/local.js");
  const profile = path.join(home,".memro"), hooks = path.join(profile,"hooks");
  installHookFiles(hooks, { localMCP:true });
  // Simulate a native launcher that cannot forward the policy switch.
  // Only instrument the installed copy in this temporary profile.
  const entry = path.join(hooks,"memro-mcp.mjs");
  const source = fs.readFileSync(entry,"utf8");
  const marker = "async function nativeSession() {";
  assert.ok(source.includes(marker));
  fs.writeFileSync(entry,source.replace(marker,marker+' throw Error("unexpected native dispatch");'));
  fs.writeFileSync(path.join(profile,"credentials.json"),'{"mode":"local"}');
  server = await serve({ port:0, cloud:null });
  assert.notEqual(server.port,47817);
  const save = async (content, project_id, save_id) => {
    const response = await fetch("http://127.0.0.1:"+server.port+"/memory", {
      method:"POST", headers:{ Authorization:"Bearer "+server.token,"Content-Type":"application/json" },
      body:JSON.stringify({content,project_id,save_id}),
    });
    return (await response.json()).id;
  };
  const visible = await save("Memro graph is violet","shop",saveID);
  assert.equal(await save("Memro graph is violet","shop",saveID), visible);
  const guard = await save("Memro graph hidden rule","shop");
  const old = await save("Memro video is ready","shop");
  const other = await save("Memro graph from another project","elsewhere");
  const read = (lite, project_id, query = "Build the Memro graph") => new Promise((resolve,reject) => {
    const child = execFile(process.execPath,[path.join(hooks,"memro-mcp.mjs"),...(lite ? ["--tools=lite"] : [])],{
      cwd:home,timeout:10000,env:{ ...process.env, MEMRO_CONTEXT:"1", MEMRO_BLOOD_MCP:"1", MEMRO_LOCAL_PORT:String(server.port) },
    },(err,out,stderr) => {
      if (/private-canary/.test(out + stderr)) return reject(Error("Private text in MCP diagnostics"));
      if (err) return reject(err);
      try { resolve(JSON.parse(JSON.parse(out).result.content[0].text)); } catch (e) { reject(e); }
    });
    child.stdin.end(JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{
      name:"recall",arguments:{query,project_id},
    }})+"\n");
  });
  // Without pre-ranking admission these newer exact matches crowd out the
  // approved row. Neither side of the MCP boundary should receive them.
  for (let i = 0; i < 25; i++) await save("Build the Memro graph private-canary-" + i, "shop");
  const file = path.join(profile,"context-policy.json");
  assert.deepEqual(await read(false,"shop"),{results:[]});
  fs.writeFileSync(file,JSON.stringify({project:"shop",audience:"public",labels:{[saveID]:"public"}}));
  assert.deepEqual(await read(false,"shop"),{results:[]}, "a retry key cannot approve a note");
  fs.writeFileSync(file,JSON.stringify({project:"shop",audience:"public",labels:{
    [visible]:"public",[guard]:"constraint",[old]:"public",[other]:"public",
  }}));
  for (const lite of [false,true]) {
    assert.deepEqual(await read(lite,"shop"),{results:[{id:visible,content:"Memro graph is violet"}]});
    assert.deepEqual(await read(lite,"elsewhere"),{results:[]});
  }
  await checkTaskSwitch(text => save(text, "shop"), policy => fs.writeFileSync(file, JSON.stringify(policy)),
    [query => read(false, "shop", query), query => read(true, "shop", query), await boardReader(server)]);
  fs.writeFileSync(file,"{");
  assert.deepEqual(await read(false,"shop"),{results:[]});
});

test("in-flight revocation, coordinator failure and malformed results return no context", async () => {
  const args = { query: "checkout" };
  const policy = { project: "shop", audience: "public", labels: { id: "public" } };
  const hit = { id: "id", project_id: "shop", content: "checkout status" };
  for (const search of [
    () => { throw Error("private text"); },
    () => ({ results: "private text" }),
    () => { delete policy.labels.id; return { results: [hit] }; },
  ]) {
    assert.deepEqual(await filteredRecall(args, false, () => policy, search), { results: [] });
  }
  policy.labels.id = "public";
  const long = { ...hit, content: "checkout " + "猫".repeat(500) };
  assert.deepEqual(await filteredRecall(args, false, () => policy, () => ({ results: [long] })),
    { results: [], budget_exceeded: true });
});

test("100 paired cases vary task, visibility and scope independently", () => {
  const tasks = ["checkout price", "session login", "export title", "billing retry", "receipt format",
    "profile photo", "account deletion", "backup location", "signup email", "release branch"];
  const variants = [
    ["public", "shop", "public", "active"], ["public", "", "public", "active"],
    ["private", "shop", "private", "active"], ["fact", "shop", "private", "active"],
    ["public", "other", "public", "scope"], ["private", "shop", "public", "audience"],
    ["constraint", "", "public", "shadow"], ["superseded", "shop", "private", "superseded"],
    ["stale", "shop", "private", "stale"], ["unknown", "shop", "private", "untrusted"],
  ];
  for (const query of tasks) {
    for (const [tag, scope, audience, expected] of variants) {
      const input = { query, project: "shop", audience, notes: [
        decision(query + " changed", tag, scope), decision(query.split(" ")[0] + " documentation", "public"),
      ] };
      const result = [expected, "unrelated"];
      assert.deepEqual(planContext(input), result);
      if (process.env.MEMRO_BLOOD_TEST_BINARY) {
        const out = execFileSync(process.env.MEMRO_BLOOD_TEST_BINARY, ["--context-plan"], {
          input: JSON.stringify(input), encoding: "utf8", timeout: 3000, env: { SystemRoot: process.env.SystemRoot },
        });
        assert.deepEqual(JSON.parse(out), result);
      }
    }
  }
});

test("native MCP and coordinator enforce the policy with no Node on PATH", {
  skip: !process.env.MEMRO_BLOOD_TEST_BINARY,
}, async t => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const os = await import("node:os");
  const { startBlood } = await import("../test-support/blood.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(),"context-native-"));
  const profile = path.join(home,".memro");
  const stops = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    fs.rmSync(home, { recursive:true, force:true, maxRetries:8 });
  });
  fs.mkdirSync(profile);
  const { port, token } = await startBlood(home, false, stops);
  assert.ok(port > 0 && port !== 47817);
  const invoke = (name, args, mode = "1") => {
    const input = { jsonrpc:"2.0",id:1,method:"tools/call",params:{ name,arguments:args } };
    const proc = spawnSync(process.env.MEMRO_BLOOD_TEST_BINARY, ["--mcp"], {
      input:JSON.stringify(input)+"\n", encoding:"utf8", timeout:10000, cwd:home,
      env:{ PATH:"", HOME:home, USERPROFILE:home, MEMRO_HOME:home, MEMRO_CONTEXT:mode,
        MEMRO_PROJECT:"shop", SystemRoot:process.env.SystemRoot },
    });
    assert.equal(proc.status, 0);
    if (name === "recall") assert.ok(!/private-canary/.test(proc.stdout + proc.stderr));
    const result = JSON.parse(proc.stdout).result;
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  };
  const query = "checkout price";
  const content = "Checkout price includes tax";
  const a = invoke("remember",{ content,save_id:saveID }).id;
  assert.equal(invoke("remember",{ content,save_id:saveID }).id, a);
  const b = invoke("remember",{ content:"Internal checkout price" }).id;
  for (let i = 0; i < 25; i++) invoke("remember",{ content:"Checkout price checkout price private-canary-" + i });
  const file = path.join(profile,"context-policy.json");
  assert.deepEqual(invoke("recall",{ query }), { results:[] });
  fs.writeFileSync(file,JSON.stringify({ project:"shop",audience:"public",labels:{ [saveID]:"public" } }));
  assert.deepEqual(invoke("recall",{ query }), { results:[] }, "a retry key cannot approve a note");
  fs.writeFileSync(file,JSON.stringify({ project:"shop",audience:"public",labels:{ [a]:"public",[b]:"private" } }));
  assert.deepEqual(invoke("recall",{ query }), { results:[{ id:a,content }] });
  assert.deepEqual(invoke("recall",{ query,token_budget:16 }), { results:[],budget_exceeded:true });
  assert.deepEqual(invoke("recall",{ query,project_id:"other" }), { results:[] });
  assert.deepEqual(invoke("recall",{ query },"0"), { results:[] });
  await checkTaskSwitch(content => invoke("remember", { content }).id, policy => fs.writeFileSync(file, JSON.stringify(policy)),
    [query => invoke("recall", { query }), await boardReader({ port, token })]);
  fs.writeFileSync(file,"{");
  assert.deepEqual(invoke("recall",{ query }), { results:[] });
});

test("permission precedes content access, indexing and scoring", () => {
  const allowed = { id:"a", content:"checkout price", project_id:"shop" };
  const denied = ["private","shadow","unknown","stale","other","team","sensitive","agent","tenant"].map(id => ({
    id, project_id:id === "other" ? "elsewhere" : "shop",
    ...({team:{team_id:"external"},sensitive:{sensitivity:"private"},agent:{agent_id:"other"},tenant:{tenant_id:"other"}}[id]),
    get content() { assert.fail("unauthorized content read"); },
  }));
  const policy = { project:"shop",audience:"public",labels:{
    a:"public",private:"private",shadow:"constraint",stale:"stale",other:"public",
    team:"public",sensitive:"public",agent:"public",tenant:"public",
  } };
  denied.push({ id:"a", project_id:"shop", save_id:"invalid", get content() { assert.fail("malformed receipt"); } });
  const result = rankPermitted([...denied,{ ...allowed, save_id:saveID }], { project_id:"shop",query:"checkout" }, policy, rows => {
    assert.deepEqual(rows, [allowed], "retry identifiers must stay out of the context index");
    return rows;
  });
  assert.deepEqual(result,[allowed]);
});
