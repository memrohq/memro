// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import { spawnSync } from "./child.js";
import { memroHome } from "./home.js";
import { readCredentials, writeCredentials } from "./keychain.js";

export function composeSpec({ image, password, port }) {
  return {
    services: {
      db: {
        image: "pgvector/pgvector:pg16",
        environment: { POSTGRES_PASSWORD: password },
        volumes: ["database:/var/lib/postgresql/data"],
        healthcheck: { test: ["CMD", "pg_isready", "-U", "postgres"], interval: "2s", retries: 30 },
      },
      backend: {
        image, ports: ["127.0.0.1:" + port + ":8081"],
        volumes: ["files:/data/files"],
        environment: {
          DATABASE_URL: "postgres://postgres:" + password + "@db:5432/postgres?sslmode=disable",
          MIGRATE_ON_STARTUP: "true", BASE_URL: "http://127.0.0.1:" + port,
          FILE_STORAGE_PATH: "/data/files", OPENAI_API_KEY: "", VOYAGE_API_KEY: "",
          EMBEDDING_QUERY_TIMEOUT_MS: "500",
        },
        depends_on: { db: { condition: "service_healthy" } },
        healthcheck: { test: ["CMD", "wget", "-qO-", "http://127.0.0.1:8081/health"], interval: "2s", retries: 45 },
      },
    },
    volumes: { database: {}, files: {} },
  };
}

function runDocker(args, options) {
  const result = spawnSync("docker", args, { ...options, encoding: "utf8", stdio: "pipe" });
  if (result.error?.code === "ENOENT") throw Error("Install Docker with Compose v2 to run the local server.");
  if (result.status !== 0) {
    // Compose diagnostics may include expanded configuration. Never echo them.
    if (/ghcr\.io/i.test(result.stderr) && /denied|forbidden|unauthorized/i.test(result.stderr)) {
      throw Error("Docker could not pull the public Memro image. Check saved ghcr.io credentials. If expired, consider docker logout ghcr.io.");
    }
    if (args.includes("exec")) throw Error("Local initialization failed. Check that the server supports local-init and that the original key is available.");
    throw Error("Docker could not manage local Memro. Check Docker, Compose, disk space and port availability.");
  }
  return result.stdout.trim();
}

const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const token = () => randomBytes(32).toString("base64url");

export async function localStack(action, { home = memroHome(), env = process.env, docker = runDocker } = {}) {
  const dir = path.join(home, ".memro", "stack");
  if (action === "status") return manage(action, home, env, docker);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, "operation.lock");
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    throw Error("Local setup already in progress. If interrupted, verify the PID in " + lock + " before removing that file.");
  }
  try { return manage(action, home, env, docker); }
  finally { fs.unlinkSync(lock); }
}

function manage(action, home, env, docker) {
  const root = path.join(home, ".memro");
  const dir = path.join(root, "stack");
  const state = path.join(dir, "settings.json");
  const active = path.join(root, "credentials.json");
  const parked = path.join(dir, "credentials.json");
  if (!["up", "down", "status"].includes(action)) throw Error("Unknown local stack action");
  if (action !== "up" && !fs.existsSync(state)) return "Local server is not configured.";
  if (action === "up" && (env.MEMRO_API_KEY || env.MEMRO_API_URL)) throw Error("Unset MEMRO_API_KEY and MEMRO_API_URL before starting a local server.");
  const saved = fs.existsSync(state) ? read(state) : null;
  if (saved && (!/^memro-[0-9a-f]{16}$/.test(saved.project) || !Number.isInteger(saved.port) ||
      saved.port < 20000 || saved.port >= 49000 || !/^[A-Za-z0-9_-]{43}$/.test(saved.password))) {
    throw Error("Invalid local server settings. Restore the original stack settings before continuing.");
  }
  const ownsActive = () => {
    try { return !!saved && read(active).local_stack === saved.project; } catch { return false; }
  };
  if (action === "up" && fs.existsSync(active) && !ownsActive()) {
    throw Error("An existing Memro connection was found. Use a separate MEMRO_HOME for local setup.");
  }
  const image = saved?.image || env.MEMRO_LOCAL_IMAGE;
  if (!image || !/^[a-zA-Z0-9./:@_-]+$/.test(image)) throw Error("Set MEMRO_LOCAL_IMAGE to a trusted Memro server build with local-init.");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("COMPOSE_")));
  childEnv.COMPOSE_DISABLE_ENV_FILE = "1";
  const options = { cwd: dir, env: childEnv, timeout: 10000 };
  const endpoint = env.DOCKER_HOST && !env.DOCKER_CONTEXT ? env.DOCKER_HOST :
    docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], options);
  if (!/^(unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/.test(endpoint)) throw Error("Select a local Docker socket to keep Memro on this computer.");
  const config = saved || { project: "memro-" + randomBytes(8).toString("hex"), port: randomInt(20000, 49000), password: token(), image };
  if (!saved) fs.writeFileSync(state, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  const api = "http://127.0.0.1:" + config.port;
  const spec = path.join(dir, "compose.json");
  const compose = (args, extra = {}) => docker(["compose", "--project-name", config.project, "--file", spec, ...args], { ...options, ...extra });
  if (action === "status") {
    if (!fs.existsSync(spec)) return "Local server setup incomplete.";
    const running = compose(["ps", "--services", "--filter", "status=running"]).split(/\s+/);
    return running.includes("backend") && running.includes("db") ? "Local server running at " + api : "Local server stopped or incomplete.";
  }
  if (action === "down") {
    if (ownsActive()) fs.renameSync(active, parked);
    if (fs.existsSync(spec)) compose(["down"], { timeout: 90000 });
    return "Stopped local Memro. Data volumes preserved.";
  }
  const current = ownsActive() ? active : parked;
  if (!fs.existsSync(current)) {
    if (fs.existsSync(spec)) throw Error("Restore the original local Memro credentials before restarting.");
    writeCredentials(parked, { local_stack: config.project, api_url: api, api_key: "memro_sk_" + token() });
  }
  const creds = readCredentials(current);
  if (creds?.local_stack !== config.project || creds.api_url !== api || !creds.api_key) throw Error("Unlock the original local Memro credentials to continue.");
  fs.writeFileSync(spec, JSON.stringify(composeSpec({ ...config, image })), { mode: 0o600 });
  compose(["up", "-d", "--wait", "--wait-timeout", "100"], { timeout: 300000 });
  const id = compose(["exec", "-T", "-e", "MEMRO_LOCAL_INIT=1", "backend", "memro-api", "local-init"], { input: creds.api_key + "\n", timeout: 20000 });
  if (!/^[0-9a-f]{64}$/.test(id) || (creds.agent_id && creds.agent_id !== id)) throw Error("Could not initialize the original local identity.");
  if (current === parked) {
    // Preserve keychain references without writing the secret a second time.
    const pending = read(parked);
    fs.writeFileSync(parked + ".new", JSON.stringify({ ...pending, agent_id: id }), { mode: 0o600 });
    fs.renameSync(parked + ".new", parked);
    fs.copyFileSync(parked, active, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(parked);
  }
  return "Local Memro running at " + api + " (keyword search). Run memro board to see agents.";
}
