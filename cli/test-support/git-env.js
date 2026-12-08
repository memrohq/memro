import fs from "node:fs";
import path from "node:path";

/** Keep temporary Git repos independent of the host's autocrlf/hooks/settings. */
export function isolateGit(root) {
  const config = path.join(root, "memro-test.gitconfig");
  fs.writeFileSync(config, "[core]\n\tautocrlf = false\n\tfscache = true\n");
  process.env.GIT_CONFIG_GLOBAL = config;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_OPTIONAL_LOCKS = "0";
  process.env.GIT_TERMINAL_PROMPT = "0";
}
