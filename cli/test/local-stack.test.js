// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { report } from "../src/ui.js";
import { localStack, composeSpec, localServerOption } from "../src/local-stack.js";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-stack-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, ".memro", "credentials.json");
  const calls = [];
  const options = { home, env: { MEMRO_LOCAL_IMAGE: "test/server:dev" },
    docker(args, opts) {
      calls.push({ args, opts });
      if (args[0] === "context") return "unix:///var/run/docker.sock";
      if (args.includes("exec")) return "b".repeat(64);
      if (args.includes("ps")) return "backend\ndb";
      return "";
    } };
  return { file, calls, options };
}

test("fresh setup discovers Docker and pins the released server across restarts", async t => {
  const { options, file } = fixture(t);
  options.env = {};
  assert.equal(localServerOption(options).available, true);
  assert.equal(fs.existsSync(path.dirname(file)), false);
  await localStack("up", options);
  const stack = path.join(path.dirname(file), "stack");
  const image = () => JSON.parse(fs.readFileSync(path.join(stack, "compose.json"))).services.backend.image;
  const pinned = image();
  assert.match(pinned, /^ghcr[.]io[/]memrohq[/]memro:0[.]1[.]15@sha256:[0-9a-f]{64}$/);
  await localStack("down", options);
  options.env.MEMRO_LOCAL_IMAGE = "other/server:dev";
  await localStack("up", options);
  assert.equal(image(), pinned);
});

test("a custom image is retained and a damaged saved image never falls back", async t => {
  const { options, file, calls } = fixture(t);
  await localStack("up", options);
  const state = path.join(path.dirname(file), "stack", "settings.json");
  const saved = JSON.parse(fs.readFileSync(state));
  assert.equal(saved.image, "test/server:dev");
  options.env = {};
  await localStack("up", options);
  assert.equal(JSON.parse(fs.readFileSync(state)).image, saved.image);
  delete saved.image;
  fs.writeFileSync(state, JSON.stringify(saved));
  calls.length = 0;
  assert.throws(() => localServerOption(options), /original local server image/);
  await assert.rejects(localStack("up", options), /original local server image/);
  assert.equal(calls.length, 0);
});

test("local up never replaces a cloud or offline connection", async t => {
  const { file, calls, options } = fixture(t);
  fs.mkdirSync(path.dirname(file));
  for (const value of ['{"mode":"local"}','{"api_key":"old"}','bad json']) {
    fs.writeFileSync(file, value);
    await assert.rejects(localStack("up", options), /connection/);
    assert.equal(fs.readFileSync(file, "utf8"), value);
  }
  assert.equal(calls.length, 0);
});

test("local stack keeps the database private and the API on loopback", () => {
  const spec = composeSpec({ image: "test/server:dev", password: "test", port: 30002 });
  assert.equal(spec.services.db.ports, undefined);
  assert.deepEqual(spec.services.backend.ports, ["127.0.0.1:30002:8081"]);
  assert.ok(spec.volumes.database && spec.volumes.files);
  assert.equal(spec.services.backend.environment.OPENAI_API_KEY, "");
});

test("up/down/up reuses the key, keeps volumes and parks credentials while stopped", async t => {
  const { file, calls, options } = fixture(t);
  await localStack("up", options);
  const creds = JSON.parse(fs.readFileSync(file));
  assert.match(creds.api_url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(creds.agent_id, "b".repeat(64));
  assert.match(creds.api_key, /^memro_sk_[\w-]{43}$/);
  assert.match(await localStack("status", options), /running/);
  await localStack("down", options);
  assert.equal(fs.existsSync(file), false);
  await localStack("up", options);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), creds);
  assert.equal(calls.some(c => c.args.includes("--volumes") || c.args.includes("-v")), false);
  for (const { args, opts } of calls) {
    assert.ok(!JSON.stringify(args).includes(creds.api_key));
    if (args.includes("exec")) assert.equal(opts.input.trim(), creds.api_key);
  }
});

test("failed bootstrap leaves credentials inactive and retry uses the original key", async t => {
  const { file, calls, options } = fixture(t);
  const docker = options.docker;
  await assert.rejects(localStack("up", { ...options, docker(args, opts) {
    const out = docker(args, opts);
    return args.includes("exec") ? "invalid" : out;
  }}), /initializ/);
  assert.equal(fs.existsSync(file), false);
  await localStack("up", options);
  const inputs = calls.filter(c => c.args.includes("exec")).map(c => c.opts.input);
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0], inputs[1]);
});

test("remote Docker hosts and ambient account credentials are refused", async t => {
  const { options } = fixture(t);
  await assert.rejects(localStack("up", { ...options, docker: () => "ssh://elsewhere" }), /local Docker/);
  for (const name of ["MEMRO_API_KEY", "MEMRO_API_URL"]) {
    await assert.rejects(localStack("up", { ...options, env: { ...options.env, [name]: "ambient" } }), /MEMRO_API/);
  }
});

test("missing key does not generate a replacement for an existing database", async t => {
  const { options, file, calls } = fixture(t);
  await localStack("up", options);
  fs.unlinkSync(file);
  calls.length = 0;
  await assert.rejects(localStack("up", options), /original local Memro credentials/);
  assert.ok(!calls.some(c => c.args.includes("exec")));
});

test("another setup cannot race a local startup", async t => {
  const { options, file } = fixture(t);
  const dir = path.join(path.dirname(file), "stack");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "operation.lock"), "123");
  await assert.rejects(localStack("up", options), /already in progress/);
  assert.equal(fs.readFileSync(path.join(dir, "operation.lock"), "utf8"), "123");
});

test("model failure starts keyword search and retries only the requested model on restart", async t => {
  const { options, file, calls } = fixture(t);
  const warnings = [];
  const load = () => JSON.parse(fs.readFileSync(path.join(path.dirname(file), "stack", "compose.json")));
  const message = await localStack("up", { ...options, choice: "local", notify: value => warnings.push(value),
    weights: async () => { throw Error("offline"); } });
  assert.match(message, /keyword search/);
  assert.equal(warnings.length, 1);
  assert.ok(!load().services.embedder);
  await localStack("down", options);
  await localStack("up", { ...options, weights: async () => {} });
  const spec = load();
  assert.equal(spec.services.backend.environment.EMBEDDING_BASE_URL, "http://embedder:8080");
  assert.equal(spec.services.embedder.ports, undefined);
  assert.equal(spec.networks.models.internal, true);
  assert.ok(calls.some(call => call.args.includes("embedder")));
});

test("a cloud choice is disclosed and never persists a provider key to disk", async t => {
  const { options, file } = fixture(t);
  const warnings = [];
  await localStack("up", { ...options, choice: "voyage", env: { ...options.env, VOYAGE_API_KEY: "private-key" },
    notify: value => warnings.push(value) });
  assert.match(warnings[0], /charges/);
  for (const name of ["settings.json", "compose.json"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(path.dirname(file), "stack", name), "utf8"), /private-key/);
  }
  await localStack("down", options);
  assert.match(await localStack("up", options), /keyword search/);
  await assert.rejects(localStack("up", { ...options, choice: "openai" }), /rebuild/);
});

test("restart finds the original Ollama model even after the tag order changes", async t => {
  const { options, file } = fixture(t);
  const { discoverEmbeddings } = await import("../src/embedding-choices.js");
  const original = "nomic-embed-text:latest";
  const inspected = [];
  let names = [original];
  const discover = opts => discoverEmbeddings({ ...opts, fetchImpl: async (url, request) => {
    if (url.endsWith("/api/tags")) return Response.json({ models: names.map(name => ({ name })) });
    inspected.push(JSON.parse(request.body).model);
    return Response.json({ capabilities: ["embedding"] });
  } });
  const up = () => localStack("up", { ...options, discover });
  await up();
  await localStack("down", options);
  names = [...Array.from({ length: 6 }, (_, i) => "bge-m3:v" + i), original];
  assert.match(await up(), /ollama with keyword fallback/);
  const spec = JSON.parse(fs.readFileSync(path.join(path.dirname(file), "stack", "compose.json")));
  assert.equal(spec.services.backend.environment.EMBEDDING_MODEL, original);
  assert.match(await localStack("status", options), /nomic-embed-text:latest/);
  names.pop();
  assert.match(await up(), /keyword search/);
  assert.match(await localStack("status", options), /keyword search.*local up.*ollama/i);
  assert.deepEqual(inspected, [original, original]);
});

test("status distinguishes a stopped model container from a running one", async t => {
  const { options } = fixture(t);
  await localStack("up", { ...options, choice: "local", weights: async () => {} });
  assert.match(await localStack("status", options), /embedder stopped.*local up/i);
  const docker = (args, opts) => args.includes("ps") ? "backend\ndb\nembedder" : options.docker(args, opts);
  assert.match(await localStack("status", { ...options, docker }), /bge-small-en-v1.5-q8_0/);
});

test("guided local startup installs selected tools only after server initialization", async t => {
  const { runLocalUp } = await import("../src/local-stack.js");
  const { options, file } = fixture(t);
  const targets = [{ id: "codex" }];
  const setup = { targets, scope: "project", cwd: options.home, embeddings: "keywords",
    install({ targets: selected, scope, cwd, preserveRemote }) {
      assert.equal(selected, targets);
      assert.equal(scope, "project");
      assert.equal(cwd, options.home);
      assert.ok(preserveRemote);
      assert.equal(JSON.parse(fs.readFileSync(file)).agent_id, "b".repeat(64));
      return 1;
    } };
  await assert.rejects(runLocalUp(setup, { ...options, docker: () => { throw Error("offline"); } }), /offline/);
  assert.equal(fs.existsSync(file), false);
  const result = await runLocalUp(setup, options);
  assert.equal(result.installed, 1);
  assert.match(result.message, /keyword search/);
});

test("Docker coverage uses only the local identity and selected model, even with the embedder stopped", async t => {
  const { options, file } = fixture(t);
  await localStack("up", { ...options, choice: "local", weights: async () => {} });
  const creds = JSON.parse(fs.readFileSync(file));
  let output = "2|3|1", query;
  const docker = (args, opts) => {
    if (!args.includes("psql")) return options.docker(args, opts);
    query = { args, opts };
    if (output instanceof Error) throw output;
    return output;
  };
  const status = () => localStack("status", { ...options, docker });
  const text = await status();
  assert.match(text, /36.8 MB weights/);
  assert.match(text, /embedder stopped/);
  assert.match(text, /2 of 3 memories indexed · 66% coverage · 1 remaining/);
  assert.ok(query.args.includes("model=bge-small-en-v1.5-q8_0"));
  assert.ok(query.args.includes("agent=" + creds.agent_id));
  assert.ok(query.args.includes("width=384"));
  assert.match(query.opts.input, /BEGIN READ ONLY/);
  assert.ok(!JSON.stringify(query).includes(creds.api_key));
  output = "0|0|0";
  assert.match(await status(), /No local memories yet/);
  for (output of ["3|2|1", "1|2|2", "private output", new Error("private details")]) {
    const report = await status();
    assert.match(report, /coverage unavailable/);
    assert.doesNotMatch(report, /private|% coverage/);
  }
  query = null;
  fs.writeFileSync(file, JSON.stringify({ ...creds, local_stack: "other" }));
  assert.match(await status(), /credentials inactive/);
  assert.equal(query, null);
});

test("Docker status discloses remote processing without probing a provider or printing its key", async t => {
  const { options } = fixture(t);
  t.mock.method(globalThis, "fetch", () => assert.fail("provider probe"));
  await localStack("up", { ...options, choice: "openai", env: { OPENAI_API_KEY: "fixture-secret" } });
  const docker = (args, opts) => args.includes("psql") ? "1|1|1" : options.docker(args, opts);
  const text = await localStack("status", { ...options, docker });
  assert.match(text, /text-embedding-3-small/);
  assert.match(text, /API charges may apply/);
  assert.match(text, /100% coverage/);
  assert.doesNotMatch(text, /fixture-secret/);
  for (const columns of [32, 40]) {
    let printed = "";
    report(text, { isTTY: true, columns, write(chunk) { printed += chunk; } });
    for (const line of text.split("\n")) assert.ok(printed.includes(line), "cropped at " + columns + " columns: " + line);
    assert.match(printed, /API charges may apply/);
    assert.match(printed, /0 remaining/);
  }
});

test("Ollama status counts only the saved model without probing the service", async t => {
  const { options } = fixture(t);
  await localStack("up", { ...options, choice: "ollama",
    discover: async () => ({ ollamaModel: "nomic-embed-text:latest" }) });
  t.mock.method(globalThis, "fetch", () => assert.fail("provider probe"));
  const docker = (args, opts) => {
    if (!args.includes("psql")) return options.docker(args, opts);
    assert.ok(args.includes("model=nomic-embed-text:latest"));
    assert.ok(args.includes("width=0"));
    return "0|2|0";
  };
  assert.match(await localStack("status", { ...options, docker }), /0 of 2 memories indexed · 0% coverage/);
});

test("embeddings status routes a Docker connection through the local socket guard", async t => {
  const { options } = fixture(t);
  await localStack("up", options);
  const { main } = await import("../src/cli.js");
  const original = process.env;
  process.env = { ...original, MEMRO_HOME: options.home, MEMRO_KEYCHAIN: "off",
    DOCKER_HOST: "ssh://example.invalid", DOCKER_CONTEXT: "" };
  delete process.env.MEMRO_API_KEY;
  delete process.env.MEMRO_API_URL;
  t.after(() => { process.env = original; });
  await assert.rejects(main(["embeddings", "status", "--staging"]), /Choose Light/);
  await assert.rejects(main(["embeddings", "status"]), /Select a local Docker socket/);
});

// Exercise the exact psql arguments and SQL on the hosted pgvector service.
// Temporary tables shadow the API tables for this connection only.
if (process.env.MEMRO_TEST_STACK_COVERAGE === "1") {
  test("pgvector coverage excludes foreign identities, old models and mismatched vectors", async t => {
    const { execFileSync } = await import("../src/child.js");
    const { options } = fixture(t);
    await localStack("up", { ...options, choice: "local", weights: async () => {} });
    const seed = `
      CREATE TEMP TABLE memories (id int PRIMARY KEY, agent_id text, tenant_id uuid);
      CREATE TEMP TABLE memory_embeddings (memory_id int, agent_id text, tenant_id uuid, model text, dims int, embedding vector);
      INSERT INTO memories SELECT i, repeat(CASE WHEN i=6 THEN 'c' ELSE 'b' END,64),
        CASE WHEN i=7 THEN gen_random_uuid() ELSE '00000000-0000-0000-0000-000000000000'::uuid END
        FROM generate_series(1,7) i;
      INSERT INTO memory_embeddings SELECT id,agent_id,tenant_id,'bge-small-en-v1.5-q8_0',
        CASE WHEN id=3 THEN 3 ELSE 384 END, array_fill(1::real,ARRAY[CASE WHEN id IN (3,4) THEN 3 ELSE 384 END])::vector
        FROM memories WHERE id NOT IN (2,5);
      INSERT INTO memory_embeddings SELECT id,agent_id,tenant_id,'old',384,array_fill(1::real,ARRAY[384])::vector
        FROM memories WHERE id IN (1,2);
    `;
    const docker = (args, opts) => {
      if (!args.includes("psql")) return options.docker(args, opts);
      // CI uses memro for both the database and role. The local stack uses postgres.
      const argv = args.slice(args.indexOf("psql") + 1).map(s => s === "postgres" ? "memro" : s);
      return execFileSync("psql", argv, { input: seed + opts.input, encoding: "utf8", timeout: opts.timeout }).trim();
    };
    assert.match(await localStack("status", { ...options, docker }), /1 of 5 memories indexed · 20% coverage/);
  });
}
