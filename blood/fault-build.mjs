// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Test only. Build a disposable copy with a pause immediately before COMMIT
// and a failed snapshot save for local-durability.test.js. No production flags.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "blood-faults-"));
function patch(name, find, replacement) {
  const file = path.join(temp, name + ".blood");
  const src = fs.readFileSync(file, "utf8");
  if (!src.includes(find)) throw Error("Missing fault site in " + file);
  fs.writeFileSync(file, src.replace(find, replacement));
}

try {
  fs.cpSync(fileURLToPath(new URL("coordinator", import.meta.url)), temp, { recursive: true });
  patch("store", "record: str) -> bool needs { std.sys.Fs }", "record: str) -> bool needs { std.sys.Fs, std.sys.Clock }");
  patch("memory", "needs { std.sys.Fs, std.sys.Random }", "needs { std.sys.Fs, std.sys.Random, std.sys.Clock }");
  patch("store", 'let _ = db.exec("COMMIT")', `if std.sys.Fs.exists(std.path.join(dir, "pause")) ?? false {
        save_bytes(std.path.join(dir, "in-transaction"), "ready") ?? return false
        std.time.sleep(std.time.Duration { ns: 30000000000 })
    }
    let _ = db.exec("COMMIT")`);
  patch("json", "let buf = std.json.encode(data)", `if std.sys.Fs.exists("\${file}.fail") ?? false { return false }
    let buf = std.json.encode(data)`);
  execFileSync("blood", ["--frozen", "build", "-o", path.resolve(process.argv[2])], { cwd: temp, stdio: "inherit" });
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
