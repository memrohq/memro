import fs from "node:fs";
import path from "node:path";

function configuredLandTest(mainDir) {
  try {
    const command = fs.readFileSync(path.join(mainDir, ".memro", "land-test"), "utf8").split(/\r?\n/)[0].trim();
    return command ? { command, source: ".memro/land-test" } : null;
  } catch {
    return null;
  }
}

function hasFile(mainDir, name) {
  try { return fs.statSync(path.join(mainDir, name)).isFile(); } catch { return false; }
}

function npmTest(mainDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(mainDir, "package.json"), "utf8"));
    const command = pkg?.scripts?.test;
    if (typeof command !== "string" || !command.trim() || /no test specified/i.test(command)) return null;
    return { command: "npm test", source: "package.json" };
  } catch {
    return null;
  }
}

function detectDefaultLandTest(mainDir) {
  if (hasFile(mainDir, "package.json")) {
    const result = npmTest(mainDir);
    if (result) return result;
  }
  if (hasFile(mainDir, "go.mod")) return { command: "go test ./...", source: "go.mod" };
  if (hasFile(mainDir, "pyproject.toml")) return { command: "python -m pytest", source: "pyproject.toml" };
  if (hasFile(mainDir, "pytest.ini")) return { command: "python -m pytest", source: "pytest.ini" };
  return null;
}

/** Select the landing gate from the explicit option, repo config, or project files. */
export function landTestCommand(mainDir, explicit = "") {
  if (explicit?.trim()) return { command: explicit.trim(), source: "--test" };
  return configuredLandTest(mainDir) || detectDefaultLandTest(mainDir);
}
