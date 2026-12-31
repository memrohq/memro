// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (!process.env.MEMRO_TEST_DATABASE_URL) throw Error("Set MEMRO_TEST_DATABASE_URL to a disposable test cluster.");
const root = fileURLToPath(new URL("../../../", import.meta.url));
const model = join(root, "blood", "model");
const temp = mkdtempSync(join(tmpdir(), "memro-sequences-"));
try {
  const corpus = join(temp, "cases.jsonl");
  const overlay = join(temp, "overlay.json");
  const generated = execFileSync("blood", ["--frozen", "run", "model.main"], {
    cwd: model, stdio: ["ignore", "pipe", "inherit"],
  });
  writeFileSync(corpus, generated);
  writeFileSync(overlay, JSON.stringify({ Replace: {
    [join(root, "server", "internal", "api", "blood_sequences_test.go")]: join(model, "replay", "sequences_test.go"),
  } }));
  execFileSync("go", ["test", "-overlay", overlay, "-count=1", "-run", "^TestBloodSequences$", "-v", "./internal/api"], {
    cwd: join(root, "server"), stdio: "inherit",
    env: { ...process.env, MEMRO_SEQUENCE_FILE: corpus, MEMRO_REQUIRE_DB_TESTS: "1" },
  });
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
