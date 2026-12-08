import os from "node:os";
import path from "node:path";

/** The Memro state root. Tests and benchmark runs can isolate all local state. */
export const memroHome = (env = process.env) => path.resolve(env.MEMRO_HOME || os.homedir());
