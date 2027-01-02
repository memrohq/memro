// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFile, execFileSync } from "../src/child.js";
import { coordinatorHome } from "../test-support/coordinator.js";
import { isolateGit } from "../test-support/git-env.js";
import { liveDownloadCheck } from "../src/plan.js";
import { sqliteAvailable } from "../src/light-store.js";

const producer = "db/invoice_export.sql", consumer = "web/invoiceDownload.mjs";
const first = "11111111", second = "22222222";
const owner = "claude-code:" + first;
const edit = (cwd, session_id, file_path) => ({ cwd, session_id, hook_event_name:"PreToolUse",
  tool_name:"Edit", tool_input:{ file_path, new_string:"private-source-canary" } });

async function nodeHooks(t) {
  let server;
  t.after(() => server?.close());
  const home = coordinatorHome(t, "download-check-");
  const dir = path.join(home, ".memro");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,"credentials.json"), '{"mode":"local"}');
  const { serve } = await import("../src/local.js");
  server = await serve({ port:0, cloud:null });
  assert.ok(server.port > 0 && server.port !== 47817);
  t.after(() => {
    if (!t.passed) {
      const { claims } = server.coordinator.routes["GET /coordination/active"]()[1];
      t.diagnostic("Fixture holds " + JSON.stringify(claims.map(({ session_id, resource }) => [session_id, resource])));
    }
  });
  const cwd = path.join(home, "shop");
  isolateGit(home);
  execFileSync("git", ["init","-q",cwd]);
  const hook = fileURLToPath(new URL("../src/hook.js",import.meta.url));
  return { cwd, run: (input, enabled) => new Promise((resolve,reject) => {
    const env = { ...process.env, MEMRO_LOCAL_PORT:String(server.port), MEMRO_HOOK_WAIT_SECONDS:"0",
      MEMRO_DISABLE_CONFLICT_SCAN:"1", MEMRO_KEYCHAIN:"off", MEMRO_FAST_CONFLICTS:enabled ? "1" : "0" };
    delete env.MEMRO_SESSION_ID;
    const child = execFile(process.execPath,[hook,"claude-code"],{ cwd, env, timeout:10000 },
      (err,out) => err ? reject(err) : resolve(out));
    child.stdin.end(JSON.stringify(input));
  }) };
}

async function bloodHooks(t) {
  const { fixture } = await import("../../blood/standalone/fixture.mjs");
  const { home, env, run, start } = fixture(t);
  env.MEMRO_REPO = "shop";
  run(["--init"]);
  await start();
  return { cwd:home, run(input,enabled) {
    env.MEMRO_FAST_CONFLICTS = enabled ? "1" : "0";
    return run(["--hook"],JSON.stringify(input));
  } };
}

const engines = [["Node",nodeHooks]];
if (process.env.MEMRO_BLOOD_TEST_BINARY) engines.push(["standalone Blood",bloodHooks]);
for (const [name,start] of engines) test(name + " hooks agree on one check of a SQL export and JS download",
  { skip: !sqliteAvailable() }, async t => {
  const { cwd, run } = await start(t);
  const check = async (who,file,enabled = true) => {
    const out = await run(edit(cwd,who,file),enabled);
    assert.ok(!out.includes("private-source-canary"));
    return JSON.parse(out.trim() || "{}").hookSpecificOutput || {};
  };
  for (const folder of ["db","web"]) fs.mkdirSync(path.join(cwd,folder));
  const sql = path.join(cwd,producer), js = path.join(cwd,consumer);
  assert.doesNotMatch((await check(second,producer)).additionalContext || "", /shared contract/);
  fs.writeFileSync(sql, "SELECT id, printf('invoice,%d', id) AS csv FROM invoices WHERE id = ?");
  assert.doesNotMatch((await check(first,consumer,false)).additionalContext || "", /shared contract/);
  assert.doesNotMatch((await check(first,"web/receiptDownload.mjs")).additionalContext || "", /shared contract/);
  const tips = [await check(first,path.normalize(consumer)), await check(second,path.normalize(producer))];
  const owners = new Set();
  for (const tip of tips) {
    assert.notEqual(tip.permissionDecision,"deny");
    assert.match(tip.additionalContext, /related invoice work.*shared contract check.*filename and contents of the same download/);
    owners.add(tip.additionalContext.match(/suggested owner ([^)]+)/)[1]);
  }
  assert.deepEqual([...owners],[owner]);
  assert.equal((await check(second,consumer)).permissionDecision,"deny");

  // Only the suggested owner checks the joined result. Both halves can pass
  // separately while the download advertises the wrong invoice.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE invoices(id INTEGER); INSERT INTO invoices VALUES(42)");
  const invoice = db.prepare(fs.readFileSync(sql,"utf8")).get(42);
  assert.equal(invoice.csv,"invoice,42");
  async function verify(session,offset) {
    assert.ok(owners.has(session));
    fs.writeFileSync(js, `export default row => ({ filename: "invoice-" + (row.id + ${offset}) + ".csv", body: row.csv });`);
    const download = (await import(pathToFileURL(js).href + "?rev=" + offset)).default(invoice);
    assert.match(download.filename,/^invoice-\d+\.csv$/);
    return download.body === invoice.csv && download.filename === "invoice-" + download.body.split(",")[1] + ".csv";
  }
  assert.equal(await verify(owner,1),false);
  assert.equal(await verify(owner,0),true);
});

test("live download advice accepts Windows and mixed separators on either side", () => {
  const peer = { session_id:"claude-code:"+second, agent:"local", lease_id:"l", repo_id:"r", expires_at:"2030-01-01T00:00:00Z" };
  const advice = (file, resource) => liveDownloadCheck([{ ...peer, resource }],owner,{ repo:"shop", repoID:"r", files:[file] },1);
  const expected = advice(consumer,"shop/"+producer);
  assert.match(expected,/shared contract check/);
  assert.equal(advice("web\\invoiceDownload.mjs","shop/"+producer),expected);
  assert.equal(advice(consumer,"shop\\db\\invoice_export.sql"),expected);
  assert.equal(advice("db\\invoice_export.sql","shop/web\\invoiceDownload.mjs"),expected);
  assert.equal(advice(consumer,"other\\db\\invoice_export.sql"),"");
});

test("live download advice excludes ambiguous, inactive and foreign evidence", () => {
  const peer = { resource:"shop/"+producer, session_id:"claude-code:"+second, agent:"local", lease_id:"l",
    repo_id:"r", expires_at:"2030-01-01T00:00:00Z" };
  const advice = row => liveDownloadCheck([row],owner,{ repo:"shop", repoID:"r", files:[consumer] },1);
  assert.match(advice(peer),/shared contract check/);
  assert.equal(liveDownloadCheck(Array(501).fill(peer),owner,{repo:"shop",repoID:"r",files:[consumer]},1),"");
  assert.equal(liveDownloadCheck([peer],owner,{repo:"shop",repoID:"r",files:[consumer,producer]},1),"");
  for (const override of [{ repo_id:"other" }, { agent:"elsewhere" }, { session_id:owner }, { released_at:"ended" },
    { lease_id:"" }, { expires_at:"invalid" }, { expires_at:"1970-01-01T00:00:00Z" }, { session_id:"a\nb" },
    { resource:"shop/invoiceDownload.js" }, { resource:"shop/invoice_receipt_export.py" }, { resource:"other/"+producer }]) {
    assert.equal(advice({ ...peer,...override }),"");
  }
});
