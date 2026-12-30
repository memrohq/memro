// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "../src/cli.js";

test("share passes an exact project and a preview receipt, never generic --yes", async () => {
  const team = "01111111-2222-4333-8444-555555555555";
  const opts = parseArgs(["share", "--team", team, "--project", "shop", "--yes"]);
  const { share } = await import("../src/share.js");
  const requests = [], out = [];
  const request = async (api, route, options) => {
    requests.push({ route, ...options });
    return { ok: true, data: { count: 1, token: "review", projects: { shop: 1 }, sample: ["Prices in cents"] } };
  };
  await share(opts.args, "https://example.test", "person", request, line => out.push(line));
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].json, { project_id: "shop" });
  assert.equal(requests[0].key, "person");
  assert.match(out.join(" "), /Prices in cents/);
  await share([...opts.args, "--confirm", "review"], "https://example.test", "person", request, () => {});
  assert.equal(requests[1].json.confirm, "review");
  await assert.rejects(share([...opts.args, "--all"], "", "person", request), /one/);
  await assert.rejects(share(opts.args, "", "", request), /login/);
  assert.equal(requests.length, 2);
});
