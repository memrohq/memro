// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// The offline suite supplies a foreground coordinator. A transient health
// timeout can start a detached fallback. Reap it in the process that owns it,
// including on command failure, before returning control to the fixture.
import { main } from "../src/cli.js";
import { watchCoordinators } from "./coordinator.js";

const drain = watchCoordinators(process.env.MEMRO_HOME);
try {
  await main(process.argv.slice(2));
} catch (err) {
  console.error(`\n✖ ${err.message}`);
  process.exitCode = 1;
} finally {
  await drain();
}
