// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Run in a fresh process after npm replaces the CLI. Use the normal guarded
// upgrade so equal-version patches, client settings and active leases survive.
import { autoUpdateHooks } from "./clients.js";

// Never fall back to a different profile if the caller's home was not passed.
if (process.env.MEMRO_HOME) autoUpdateHooks();
