// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { beforeEach } from "node:test";

// Workspace adapters have a priority order. A real terminal inherited from
// the test runner must never win over a fixture or launch a real CLI lookup.
function clearWorkspaceEnv() {
  for (const key of Object.keys(process.env)) {
    if (/^(?:HERDR_|ORCA_|T3CODE_|VSCODE_|(?:TERM_PROGRAM|WT_SESSION|TERM_SESSION_ID|ITERM_SESSION_ID)$)/i.test(key)) {
      delete process.env[key];
    }
  }
}

clearWorkspaceEnv();
beforeEach(clearWorkspaceEnv);
