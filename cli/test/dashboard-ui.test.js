// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { coordinatorHome } from "../test-support/coordinator.js";
import { serve } from "../src/local.js";

// Optional browser smoke test. Neither the CLI nor this page downloads a browser.
test("local graph, source inspection, history, context and revocation in a fresh browser", {
  skip: !process.env.MEMRO_TEST_PLAYWRIGHT || !process.env.MEMRO_TEST_CHROME,
}, async t => {
  let server, browser;
  t.after(async () => { await browser?.close(); server?.close(); });
  const home = coordinatorHome(t,"board-browser-");
  const dir = path.join(home,".memro");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,"credentials.json"), '{"mode":"local"}');
  server = await serve({ port:0, cloud:null });
  assert.ok(server.port > 0 && server.port !== 47817);
  const root = "http://127.0.0.1:" + server.port;
  const post = async (route,body) => {
    const res = await fetch(root + route, { method:"POST", body:JSON.stringify(body),
      headers:{ "Content-Type":"application/json", Authorization:"Bearer " + server.token } });
    assert.ok(res.ok);
    return res.json();
  };
  const scope = { project_id:"shop" };
  for (const [i,content] of [
    "Checkout depends on billing.ts.", "Checkout tested by checkout.test.ts.",
    "billing.ts uses Stripe.", "Claude Code implemented Checkout.",
    "Webhook depends on Stripe.", "Webhook tested by webhook.test.ts.",
    "Login uses OAuth.", "Codex implemented Login.", "Login tested by auth.test.ts.",
    "Catalog uses Redis.", "Cart depends on Catalog.", "Checkout depends on Cart.",
    "ADR-42 decided by Engineering.", "ledger.go implements Billing.",
  ].entries()) await post("/memory",{ ...scope, content, saved_by:i%2 ? "Claude Code" : "Codex" });
  await post("/memory",{ project_id:"elsewhere", content:"Checkout uses ForeignCanary." });
  const { ticket } = await post("/dashboard/ticket",scope);
  const { chromium } = await import(pathToFileURL(process.env.MEMRO_TEST_PLAYWRIGHT).href);
  browser = await chromium.launch({executablePath:process.env.MEMRO_TEST_CHROME,headless:true});
  const page = await browser.newPage({ viewport:{width:1320,height:890} });
  const errors = [];
  page.setDefaultTimeout(6000);
  page.on("pageerror",err=>errors.push(err.message));
  page.on("request",req=>{if (!req.url().startsWith(root + "/")) errors.push("Non-local request");});
  await page.goto(root + "/dashboard#" + ticket);
  const checkout = page.getByRole("button",{name:"entity · Checkout",exact:true});
  await checkout.waitFor();
  assert.equal(page.url(),root + "/dashboard");
  assert.equal(await page.locator("img").evaluate(img => img.naturalWidth),96);
  assert.equal(await page.locator("g[role=button]").count() > 14,true);
  assert.doesNotMatch(await page.locator("body").innerText(),/ForeignCanary/);
  await checkout.press("Enter");
  await page.getByRole("heading",{name:"Checkout",exact:true}).waitFor();
  assert.match(await page.locator("#inspector").innerText(),/Source line 1/);
  if(process.env.MEMRO_UI_SHOTS) await page.screenshot({path:path.join(process.env.MEMRO_UI_SHOTS,"board.png")});
  await page.getByLabel("Zoom in").click();
  await page.getByText("Fit",{exact:true}).click();
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true);
  if(process.env.MEMRO_UI_SHOTS) await page.screenshot({path:path.join(process.env.MEMRO_UI_SHOTS,"phone.png")});
  await page.getByRole("button",{name:"Memories",exact:true}).click();
  await page.locator("#query").fill("Checkout");
  await page.getByRole("button",{name:"Search",exact:true}).click();
  await page.getByText(/Matched checkout/).first().waitFor();
  await page.getByRole("button",{name:"Timeline",exact:true}).click();
  await page.locator("#when").fill("2000-01-01");
  await page.locator("#results").getByText("No matching memories.").waitFor();
  await page.getByRole("button",{name:"Context",exact:true}).click();
  await page.locator("#explanation").getByText(/preview unavailable/i).waitFor();
  await page.getByRole("button",{name:"End session"}).click();
  await page.getByText("Session closed.").waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(),/billing.ts|ForeignCanary/);
  assert.deepEqual(errors,[]);
});
