// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { suite, search, now } from "../../cli/bench/quality/evidence.mjs";
import { planPacking, assemble, score } from "../../cli/bench/quality/pack-evidence.mjs";

// The existing Blood CI job installs the compiler and runs standalone/*.test.mjs.
// Feed one batch of numeric inputs. Per-query process startup is not a recall path.
test("Blood and Node score the same evidence and produce identical packed pages", t => {
  const tmp = mkdtempSync(join(tmpdir(), "memro-evidence-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cwd = fileURLToPath(new URL("../evidence/", import.meta.url));
  const bin = join(tmp, process.platform === "win32" ? "score.exe" : "score");
  const blood = process.env.BLOOD_COMPILER || "blood";
  execFileSync(blood, ["--frozen", "test"], { cwd, timeout: 60000 });
  execFileSync(blood, ["--frozen", "build", "-o", bin], { cwd, timeout: 60000 });
  const plans = [];
  for (const task of suite) {
    const ranked = search(task);
    for (const budget of [96, 180, 512]) {
      for (const previews of [false, true]) {
        plans.push({ budget, plan: planPacking(task.query, ranked, budget, now, { previews }) });
      }
    }
  }
  const features = plans.flatMap(({ plan }) => plan.candidates.map(c => c.features));
  assert.ok(features.length > 0);
  const scores = JSON.parse(execFileSync(bin, [], { input: JSON.stringify(features), timeout: 10000 }));
  assert.deepEqual(scores, features.map(score));
  let offset = 0;
  for (const { plan, budget } of plans) {
    const end = offset + plan.candidates.length;
    assert.deepEqual(assemble(plan, budget, scores.slice(offset, end)), assemble(plan, budget));
    offset = end;
  }
});
