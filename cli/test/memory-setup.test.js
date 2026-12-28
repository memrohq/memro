// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import test from "node:test";
import { chooseMemorySetup } from "../src/memory-setup.js";
import { localServerOption } from "../src/local-stack.js";

const unused = () => assert.fail("unexpected probe");
function setup(...picks) {
  const prompts = [];
  return { prompts, options: {
    where: "local", server: () => ({ available: true }),
    discover: async () => ({ ollamaModel: "nomic-embed-text:latest", openaiKey: true, voyageKey: true }),
    choose(items, { title }) {
      prompts.push({ title, items });
      const value = picks.shift();
      if (value !== null) assert.ok(items.some(item => item.value === value), value);
      return value;
    },
  } };
}

test("Cloud leaves search to the service without probing local software", async () => {
  const answer = await chooseMemorySetup({ where: "cloud", choose: unused, server: unused, discover: unused });
  assert.equal(answer.storage, "cloud");
  assert.match(answer.disclosure, /Memro Cloud/);
});

test("a computer without Docker can use a local file without probing models", async () => {
  const { prompts, options } = setup("light");
  const answer = await chooseMemorySetup({ ...options, discover: unused,
    server: () => ({ available: false, reason: "Docker unavailable" }) });
  assert.equal(answer.storage, "light");
  assert.equal(answer.embeddings, "keywords");
  assert.deepEqual(prompts[0].items.map(item => item.value), ["light"]);
  assert.match(prompts[0].items[0].hint, /Docker unavailable/);
  assert.equal(prompts.length, 1);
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

test("no keys or Ollama means only local download and keyword options", async () => {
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
