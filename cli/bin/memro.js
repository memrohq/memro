#!/usr/bin/env node
// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
async function start() {
  const args = process.argv.slice(2);
  if (args[0] === "local" && args[1] === "gateway") {
    const { runModelGatewayCLI } = await import("../src/model-gateway.js");
    process.exitCode = await runModelGatewayCLI(args.slice(2));
    return;
  }
  const { main } = await import("../src/cli.js");
  await main(args);
}

start().catch((err) => {
  console.error(`\n✖ ${err.message}`);
  process.exit(1);
});
