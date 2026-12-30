#!/usr/bin/env node
// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { main } from "../src/cli.js";

main(process.argv.slice(2)).catch((err) => {
  console.error(`\n✖ ${err.message}`);
  process.exit(1);
});
