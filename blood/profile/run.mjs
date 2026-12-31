// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { spawn } from "../../cli/src/child.js";
import { localProfile } from "../../cli/src/light-model.js";
import { distribution, validatePort } from "../small-device/measure.mjs";
import { seed, snapshot, syntheticNode, unit } from "./fixture.mjs";

function space() {
  const {bavail,bsize} = fs.statfsSync(os.tmpdir());
  assert.ok(bavail*bsize >= 2.5*1024**3, "below disk floor");
}

async function launch(home, binary, stops, source = new URL("../../cli/src/local.js", import.meta.url).href) {
  const file = path.join(home, ".memro", "local.json");
  const child = spawn(binary || process.execPath, binary ? ["--offline"] : [
    "--input-type=module", "-e", "import {serve} from "+JSON.stringify(source)+
      ";await serve({port:0,cloud:null,loadCloud:()=>null})",
  ], {cwd:home, stdio:["ignore","ignore","inherit"], env:{
    HOME:home, USERPROFILE:home, TEMP:home, TMP:home, TMPDIR:home, MEMRO_HOME:home,
    MEMRO_LOCAL_PORT:"0", MEMRO_KEYCHAIN:"off", MEMRO_OFFLINE:"1", SystemRoot:process.env.SystemRoot,
  }});
  const exit = once(child, "exit");
  const kill = async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await exit;
  };
  stops.push(kill);
  for (let i = 0; i < 6000; i++) {
    assert.equal(child.exitCode, null, "coordinator stopped");
    // Node writeLocal truncates and rewrites this discovery file in place.
    // Wait for a complete publication before checking the writer's PID.
    let config;
    try { config = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      await wait(5);
      continue;
    }
    const {pid, port, token} = config;
    if (child.pid && pid === child.pid && token) {
      const url = "http://127.0.0.1:"+validatePort(port);
      const call = async (route, body) => {
        const res = await fetch(url+route, {method:body ? "POST" : "GET", body:JSON.stringify(body),
          headers:{authorization:"Bearer "+token, "content-type":"application/json"},
          redirect:"error", signal:AbortSignal.timeout(120000)});
        assert.equal(res.status, 200, route+" "+res.status);
        return res.json();
      };
      return {pid, kill, call};
    }
    await wait(5);
  }
  throw Error("startup timeout");
}

function sampler(pid, stops) {
  if (process.platform !== "darwin" || smoke) return async () => ({});
  const child = spawn("python3", [fileURLToPath(new URL("sample.py", import.meta.url)), String(pid)],
    {stdio:["pipe","pipe","inherit"]});
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  stops.push(() => child.stdin.end());
  return async () => {
    child.stdin.write("\n");
    const {value} = await lines.next();
    assert.ok(value, "rusage sampler failed");
    const [peak, read] = value.split(" ").map(Number);
    assert.ok(peak > 0 && read >= 0);
    return {peak, read};
  };
}

const smoke = process.argv.includes("--smoke");
const size = smoke ? 80 : 1000;
const vector = [...unit(1)];
const get = (call, query, project_id = "p0", mode = "keyword") =>
  call("/search?"+new URLSearchParams({query, project_id, mode, limit:"10"}));
const post = (call, query, project_id = "p0") =>
  call("/search", {query, project_id, ...localProfile, vector, limit:"10"});

async function trial(engine, binary, clients) {
  space();
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "profile-")));
  const dir = path.join(home, ".memro");
  const stops = [], metrics = {}, ack = new Map(), ranks = [];
  const agents = Array.from({length:clients}, (_,i) => i);
  let sample;
  async function wave(op, fn, repeats = 1) {
    space();
    const before = await sample();
    const times = [], answers = [], successful = [];
    for (let r = 0; r < repeats; ++r) {
      answers.push(...await Promise.all(agents.map(async i => {
        const start = performance.now();
        const answer = await fn(i+r*clients);
        const elapsed = performance.now()-start;
        times.push(elapsed);
        if (answer.search_mode === "hybrid") successful.push(elapsed);
        return answer;
      })));
    }
    const after = await sample();
    metrics[op] = {...distribution(times), peak_rss:after.peak,
      disk_read:after.read === undefined ? undefined : after.read-before.read};
    if (op === "hybrid" && successful.length) metrics[op].hybrid_only = distribution(successful);
    return answers;
  }
  try {
    fs.mkdirSync(dir, {mode:0o700});
    seed(dir, size);
    const original = snapshot(dir, size, ack);
    fs.writeFileSync(path.join(dir, "credentials.json"), '{"mode":"local"}');
    fs.writeFileSync(path.join(dir, "local.json"), JSON.stringify({enabled:true, engine:binary ? "blood" : undefined}));
    if (binary) fs.copyFileSync(path.join(dir,"local-memory.sqlite"), path.join(dir,"local-memory.before-blood.sqlite"));
    const hybrid = await launch(home, binary, stops, binary ? undefined : syntheticNode(home));
    sample = sampler(hybrid.pid, stops);
    const search = (q,p) => binary ? post(hybrid.call,q,p) : get(hybrid.call,q,p,"auto");
    const first = await search("bicycle");
    assert.equal(first.search_mode,"hybrid");
    assert.equal(first.results[0].id,"n0");
    const answers = await wave("hybrid", i => search("bicycle query"+i), smoke ? 1 : 3);
    metrics.hybrid.fallback = answers.filter(a => a.search_mode !== "hybrid").length;
    for (const a of answers) {
      if (binary) assert.equal(a.search_mode, "hybrid");
      if (a.search_mode === "hybrid") assert.deepEqual(a.results, first.results);
    }
    if (binary) {
      for (const p of ["p0","p1","p5","","missing","p0"]) {
        for (const q of ["bicycle","build group3","tickets","ticket40","runner"]) {
          const a = await search(q,p);
          assert.equal(a.search_mode, "hybrid");
          ranks.push(a.results);
        }
      }
    }
    await hybrid.kill();
    fs.rmSync(path.join(dir,"light-search.json"), {force:true});
    let server = await launch(home, binary, stops);
    const call = (...args) => server.call(...args);
    const recoveries = [];
    async function recover(expected) {
      const started = performance.now();
      server = await launch(home, binary, stops);
      const active = await call("/coordination/active");
      assert.deepEqual(active.claims.map(c => c.lease_id).sort(), expected.map(c => c.lease_id).sort());
      recoveries.push(performance.now()-started);
      sample = sampler(server.pid, stops);
    }
    sample = sampler(server.pid, stops);
    await get(call,"build");
    const keywords = await wave("keyword", i => get(call,"build group"+(i%7)), smoke ? 1 : 3);
    assert.ok(keywords.every(a => a.results.length));
    ranks.push(...keywords.map(a => a.results));
    const agent = (i, prefix) => ({session_id:prefix+i,resource:"repo/file"+i});
    const claim = (i,prefix) => call("/coordination/claim", {...agent(i,prefix),intent:"test"});
    const leases = await wave("claim", i => claim(i,"a"));
    assert.ok(leases.every(a => a.granted && a.lease_id));
    await server.kill();
    await recover(leases);
    await get(call,"build");
    async function save(content) {
      const {id} = await call("/memory",{project_id:"p0",content});
      assert.ok(id && !ack.has(id));
      ack.set(id, content);
      return id;
    }
    const ids = await wave("save", i => save("persist"+i));
    assert.equal((await get(call,"persist0")).results[0].id, ids[0]);
    if (binary) assert.equal((await post(call,"persist0")).results[0].id, ids[0]);
    await server.kill();
    await recover(leases);
    assert.equal((await get(call,"persist0")).results[0].id, ids[0]);
    const sent = await wave("handoff", i => call("/coordination/handoff",
      {...agent(i,"a"),lease_id:leases[i].lease_id,summary:"step"+i}));
    assert.ok(sent.every(a => a.handed_off));
    await server.kill();
    await recover([]);
    const taken = await wave("take", i => claim(i,"b"));
    assert.ok(taken.every((a,i) => a.granted && a.handoff_id && a.lease_id && a.handoff_summary === "step"+i));
    await server.kill();
    await recover(taken);
    const done = await wave("release", i => call("/coordination/release",
      {...agent(i,"b"),lease_id:taken[i].lease_id,handoff_ack:taken[i].handoff_id,status:"completed"}));
    assert.ok(done.every(a => a.released));

    await server.kill();
    await recover([]);
    // Race a second burst against SIGKILL. Count even responses buffered
    // before death but decoded afterwards. Unacknowledged commits are legal.
    const held = await claim(0,"c");
    assert.ok(held.granted && held.lease_id);
    const racing = agents.map(i => save("race"+i));
    const settled = Promise.allSettled(racing);
    await Promise.race(racing);
    await server.kill();
    for (const result of await settled) {
      if (result.status === "rejected") assert.equal(result.reason.message, "fetch failed");
    }
    await recover([held]);
    assert.equal((await get(call,"persist0")).results[0].id, ids[0]);
    await server.kill();
    assert.equal(snapshot(dir, size, ack), original);
    const state = JSON.parse(fs.readFileSync(path.join(dir,"local-state.json"),"utf8"));
    assert.equal(state.handoffs.length,0);
    if (binary && smoke) {
      // Reseed only after checking the durable fixture. Exercise the uncached
      // temporal branch and gaps in both the note and vector sequences.
      fs.rmSync(path.join(dir,"local-memory.sqlite"));
      seed(dir, size, true);
      fs.copyFileSync(path.join(dir,"local-memory.sqlite"), path.join(dir,"local-memory.before-blood.sqlite"));
      const edge = await launch(home, binary, stops);
      for (const q of ["ticket40","ticket50","bicycle","runner"]) {
        const answer = await post(edge.call, q);
        assert.equal(answer.search_mode, "hybrid");
        assert.ok(!answer.results.some(r => ["n10","n20","n40"].includes(r.id)));
        ranks.push(answer.results);
      }
      const fallback = await edge.call("/search", {query:"runner", project_id:"p0", ...localProfile, vector, version:"old"});
      assert.equal(fallback.search_mode, "keyword");
      ranks.push(fallback.results);
    }
    console.log(JSON.stringify({engine,clients,size,metrics,recovery:distribution(recoveries),verified_saves:ack.size}));
    return ranks;
  } finally {
    for (const stop of stops.reverse()) await stop();
    fs.rmSync(home, {recursive:true,force:true,maxRetries:8});
  }
}

const baseline = fs.realpathSync(process.env.MEMRO_BLOOD_TEST_BINARY);
const candidate = process.env.PROFILE_CANDIDATE && fs.realpathSync(process.env.PROFILE_CANDIDATE);
for (const clients of smoke ? [4] : [10,30,100]) {
  await trial("node", null, clients);
  const exhaustive = await trial("blood", baseline, clients);
  if (candidate) {
    const actual = await trial("candidate", candidate, clients);
    assert.deepEqual(actual, exhaustive);
    console.log(JSON.stringify({clients, equal_rankings:actual.length}));
  }
}
