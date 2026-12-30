// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCoordinator, createLocalMemory } from "./local.js";
import * as ui from "./ui.js";

// This uses the same disk store and lease handlers as the local server.
// Keep sample facts, conflicts and holds out of the user's workspace.
export async function demo({ memory = true, hooks = true } = {}) {
  ui.line("Local demo · temporary data");
  if (memory) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memro-demo-"));
    const file = path.join(dir, "memory.json");
    let store;
    try {
      store = createLocalMemory({ file });
      const content = "Launch videos are in exports/launch/.";
      const [, saved] = store.remember({ content });
      await store.close();
      store = undefined;
      store = createLocalMemory({ file });
      const [, found] = await store.search({ query: "Which folder has the launch videos?", limit: 1 });
      const hit = found.results?.[0];
      if (!saved.id || hit?.id !== saved.id || hit.content !== content) throw Error("Could not recall the saved example.");
      ui.ok("Saved and recalled after reopening", "· " + hit.content);
    } finally {
      try { await store?.close(); }
      finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
    }
  }
  if (hooks) {
    const { routes } = createCoordinator();
    const claim = routes["POST /coordination/claim"];
    const release = routes["POST /coordination/release"];
    const first = { resource: "demo/video.js", session_id: "editor", intent: "Edit video" };
    const second = { ...first, session_id: "reviewer" };
    const [, held] = claim(first);
    const [, wait] = claim(second);
    if (!held.granted || wait.granted !== false || wait.holder_session !== first.session_id) {
      throw Error("Could not verify exclusive file access.");
    }
    const [, freed] = release({ lease_id: held.lease_id });
    const [, acquired] = claim(second);
    const [, finished] = release(second);
    if (!freed.released || !acquired.granted || !finished.released) throw Error("Could not hand off the file.");
    ui.ok("Two demo agents", "· The second waited for video.js and got it after release.");
  }
}
