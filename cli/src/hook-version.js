import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { memroHome } from "./home.js";

// Install identical bytes from LF and CRLF checkouts, including Git for Windows.
export const hookSource = () => fs.readFileSync(new URL("./hook.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");

/** The CLI's expected build, independent of what this machine has installed. */
export function expectedHookVersion(source = hookSource()) {
  const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  return version + "+" + createHash("sha256").update(source).digest("hex").slice(0, 12);
}

/** Read only the small install stamp. Never send arbitrary file contents. */
export function readHookVersion() {
  try {
    const file = path.join(memroHome(), ".memro", "hooks", "hook-version.json");
    const { hook } = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof hook === "string" && hook.length <= 100 &&
        /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?\+[a-f0-9]{12}$/.test(hook)) return hook;
  } catch { /* older or incomplete installation */ }
  return "unknown";
}
