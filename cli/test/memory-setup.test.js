// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chooseMemorySetup } from "../src/memory-setup.js";
import { localServerOption } from "../src/local-stack.js";

const unused = () => assert.fail("unexpected probe");
function setup(...picks) {
  const prompts = [];
  return { prompts, options: {
    where: "local", sqlite: () => true, server: () => ({ available: true }),
    discover: async () => ({ ollamaModel: "nomic-embed-text:latest", ollamaDigest: "fixture", openaiKey: true, voyageKey: true }),
    choose(items, { title }) {
      prompts.push({ title, items });
      const value = picks.shift();
      if (value !== null) assert.ok(items.some(item => item.value === value), value);
      return value;
    },
  } };
}

test("storage labels explain the choices without changing saved values", async () => {
  const { prompts, options } = setup("light", "keywords");
  await chooseMemorySetup(options);
  assert.deepEqual(prompts[0].items.map(({ value, label }) => [value, label]), [
    ["light", "Simple: saved on this computer, nothing to install"],
    ["docker", "Full server: needs Docker"],
  ]);
});

test("missing Docker is explained without setup variables", () => {
  const docker = () => { throw Object.assign(Error("spawn docker ENOENT"), { code: "ENOENT" }); };
  const option = localServerOption({ env: { MEMRO_LOCAL_IMAGE: "fixture" }, docker, home: "/nonexistent" });
  assert.equal(option.reason, "Docker is not installed.");
});

test("Cloud leaves search to the service without probing local software", async () => {
  const answer = await chooseMemorySetup({ where: "cloud", choose: unused, server: unused, discover: unused });
  assert.equal(answer.storage, "cloud");
  assert.match(answer.disclosure, /Memro Cloud/);
});

test("a computer without Docker can use a local file without starting services", async () => {
  const { prompts, options } = setup("keywords");
  const lines = [];
  const answer = await chooseMemorySetup({ ...options, info: text => lines.push(text),
    server: () => ({ available: false, reason: "Docker is not installed." }) });
  assert.equal(answer.storage, "light");
  assert.equal(answer.embeddings, "keywords");
  assert.deepEqual(lines, ["Memories stay in a file on this computer. Docker is not installed."]);
  assert.deepEqual(prompts.map(p => p.title), ["How should Memro search memories?"]);
  assert.equal(prompts[0].items[0].value, "local");
});

test("storage and search can both be cancelled without starting anything", async () => {
  assert.equal(await chooseMemorySetup({ ...setup(null).options, discover: unused }), null);
  assert.equal(await chooseMemorySetup(setup("docker", null).options), null);
});

test("search choices describe the download and disclose provider data flows", async () => {
  for (const choice of ["keywords", "ollama", "local", "openai", "voyage"]) {
    const { prompts, options } = setup("docker", choice);
    const answer = await chooseMemorySetup(options);
    assert.equal(answer.storage, "docker");
    assert.equal(answer.embeddings, choice);
    const items = prompts[1].items;
    assert.equal(items[0].value, "ollama");
    assert.match(items[0].hint, /nomic-embed-text/);
    assert.match(items.find(i => i.value === "local").hint, /36.8 MB/);
    if (["openai", "voyage"].includes(choice)) {
      assert.match(answer.disclosure, /memory and query text/i);
      assert.match(answer.disclosure, /charges/i);
    } else assert.match(answer.disclosure, /on this computer/);
  }
});

test("missing keys are explained and Ollama is hidden without a model", async () => {
  const { prompts, options } = setup("docker", "keywords");
  await chooseMemorySetup({ ...options, discover: async () => ({}) });
  assert.deepEqual(prompts[1].items.map(i => i.value), ["local", "keywords"]);
});

test("Docker detection never contacts a remote engine or pulls an image", () => {
  const env = { MEMRO_LOCAL_IMAGE: "fixture", DOCKER_HOST: "ssh://remote" };
  assert.equal(localServerOption({ env, docker: unused, home: "/nonexistent" }).available, false);
  const calls = [];
  const docker = args => {
    calls.push(args[0]);
    if (args[0] === "context") return "unix:///var/run/docker.sock";
    return "ok";
  };
  assert.equal(localServerOption({ env: { MEMRO_LOCAL_IMAGE: "fixture" }, docker, home: "/nonexistent" }).available, true);
  assert.deepEqual(calls, ["context", "compose", "info"]);
});

test("reconnecting an existing server honors its model without another discovery", async () => {
  const { options, prompts } = setup("docker");
  const answer = await chooseMemorySetup({ ...options, discover: unused,
    server: () => ({ available: true, saved: "voyage" }) });
  assert.equal(prompts.length, 1);
  assert.equal(answer.embeddings, "voyage");
  assert.match(answer.disclosure, /Voyage AI/);
  assert.match(prompts[0].items[0].hint, /Voyage AI/);
});

test("a missing runtime and a cancelled download choice have no setup side effects", async () => {
  const { options } = setup("docker", null);
  const fakeHome = "/nonexistent";
  assert.equal(localServerOption({ env: {}, home: fakeHome, docker: unused }).available, false);
  assert.equal(localServerOption({ home: fakeHome, env: { MEMRO_LOCAL_IMAGE: "fixture" },
    docker: () => { throw Error("unavailable"); } }).available, false);
  assert.equal(await chooseMemorySetup({ ...options, discover: async () => ({}) }), null);
});

test("repeat setup offers only storage that can reuse the active connection", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-choice-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, ".memro");
  fs.mkdirSync(path.join(root, "stack"), { recursive: true });
  const credentials = path.join(root, "credentials.json");
  const state = path.join(root, "stack", "settings.json");
  const env = { MEMRO_LOCAL_IMAGE: "fixture" };
  const server = docker => () => localServerOption({ home, env, docker });
  fs.writeFileSync(credentials, JSON.stringify({ mode: "local" }));
  const light = setup("keywords");
  const lines = [];
  await chooseMemorySetup({ ...light.options, server: server(unused), info: text => lines.push(text) });
  assert.deepEqual(light.prompts.map(p => p.title), ["How should Memro search memories?"]);
  assert.deepEqual(lines, ["Memories stay in a file on this computer."]);
  const project = "memro-0123456789abcdef";
  fs.writeFileSync(credentials, JSON.stringify({ local_stack: project, api_key: "fixture" }));
  fs.writeFileSync(state, JSON.stringify({ project, image: "fixture", port: 22000, password: "a".repeat(43), embeddings: "keywords" }));
  const active = await chooseMemorySetup({ where: "local", choose: unused, discover: unused,
    info: text => lines.push(text), server: server(() => "unix:///var/run/docker.sock") });
  assert.equal(active.storage, "docker");
  assert.equal(active.embeddings, "keywords");
  assert.match(lines.at(-1), /local server/);
  await assert.rejects(chooseMemorySetup({ where: "local", choose: unused,
    server: server(() => { throw Error("offline"); }) }), /Docker/);
  fs.writeFileSync(state, '{"password":"sensitive');
  await assert.rejects(chooseMemorySetup({ where: "local", choose: unused, server: server(unused) }),
    { message: /Restore the original local server settings/ });
  fs.unlinkSync(credentials);
  assert.equal(server(unused)().available, false);
  assert.equal(fs.readFileSync(state, "utf8"), '{"password":"sensitive');
});

test("Back from search revisits storage, then returns to What without installing", async () => {
  const backToken = Symbol("back");
  const answers = ["light", backToken, backToken];
  const titles = [];
  const result = await chooseMemorySetup({ where: "local", sqlite: () => true, backToken, server: () => ({ available: true }),
    discover: async () => ({}), choose(items, options) {
      titles.push(options.title);
      if (titles.length === 2) assert.deepEqual(items.map(i => i.value), ["local", "keywords"]);
      return answers.shift();
    } });
  assert.equal(result, backToken);
  assert.equal(titles.length, 3);
  assert.equal(titles[0], titles[2]);
});

test("Back from Tools returns to search with the previous answer selected", async () => {
  const previous = { storage: "docker", embeddings: "keywords" };
  const result = await chooseMemorySetup({ ...setup().options, previous,
    choose(items, { title, defaultIndex }) {
      assert.match(title, /search memories/);
      assert.equal(items[defaultIndex].value, "keywords");
      return null;
    } });
  assert.equal(result, null);
});

test("Light shows the measured download and only offers configured providers", async () => {
  const { prompts, options } = setup("light", "ollama");
  const answer = await chooseMemorySetup(options);
  assert.deepEqual(prompts[1].items.map(i => i.value), ["local", "ollama", "openai", "voyage", "keywords"]);
  assert.match(prompts[1].items[0].hint, /45.5 MB.*Hugging Face.*jsDelivr/);
  assert.equal(answer.config.digest, "fixture");
  assert.match(prompts[1].items[2].hint, /existing and new memories/);
});

test("an older Node keeps keyword search without discovery or downloads", async () => {
  const { prompts, options } = setup("light", "keywords");
  const lines = [];
  const answer = await chooseMemorySetup({ ...options, sqlite: () => false, discover: unused, info: s => lines.push(s) });
  assert.equal(answer.config.provider, "keywords");
  assert.equal(prompts.length, 1);
  assert.match(lines.join(" "), /Update Node/);
});

test("local server shortcuts keep using local tools without a cloud login", async t => {
  const { execFileSync } = await import("../src/child.js");
  const { fileURLToPath } = await import("node:url");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "memro-reconnect-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, ".memro");
  fs.mkdirSync(path.join(root, "stack"), { recursive: true });
  const project = "memro-0123456789abcdef";
  const saved = JSON.stringify({ local_stack: project, api_key: "fixture", api_url: "http://127.0.0.1:22000" });
  const credentials = path.join(root, "credentials.json");
  fs.writeFileSync(credentials, saved);
  fs.writeFileSync(path.join(root, "stack", "settings.json"), JSON.stringify({ project, port: 22000 }));
  const guard = path.join(home, "guard.cjs");
  fs.writeFileSync(guard, 'global.fetch = () => { throw Error("unexpected network request"); };');
  for (const args of [["--no-memory"], []]) {
    const output = execFileSync(process.execPath, ["--require", guard,
      fileURLToPath(new URL("../bin/memro.js", import.meta.url)), "connect", "--client", "codex", ...args], {
      cwd: home, encoding: "utf8", timeout: 30000, env: {
        HOME: home, USERPROFILE: home, MEMRO_HOME: home, CODEX_HOME: path.join(home, ".codex"),
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      },
    });
    assert.doesNotMatch(output, /api\.memro\.co|Join your team/);
    assert.equal(fs.readFileSync(credentials, "utf8"), saved);
    assert.equal(fs.existsSync(path.join(home, ".codex", "config.toml")), !args.length);
  }
});

test("Light accepts the default model in one selection", async () => {
  const quick = setup("light", "local");
  const result = await chooseMemorySetup(quick.options);
  assert.equal(quick.prompts.length, 2);
  assert.match(result.disclosure, /bge-small-en/);
});

test("Back from search skips fixed storage, even when returning from Tools", async () => {
  const backToken = Symbol("back");
  for (const previous of [undefined, { storage: "light", embeddings: "keywords" }]) {
    let asked = 0;
    const answer = await chooseMemorySetup({ ...setup().options, previous, backToken,
      server: () => ({ available: false }),
      choose(items, { title, defaultIndex }) {
        assert.match(title, /search memories/);
        assert.equal(items[defaultIndex].value, previous ? "keywords" : "local");
        assert.equal(++asked, 1);
        return backToken;
      } });
    assert.equal(answer, backToken);
    assert.equal(asked, 1);
  }
});

test("fixed file storage on old Node skips both pickers", async () => {
  const answer = await chooseMemorySetup({ where: "local", sqlite: () => false,
    server: () => ({ available: false }), choose: unused, discover: unused });
  assert.equal(answer.config.provider, "keywords");
});
