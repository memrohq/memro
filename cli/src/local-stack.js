// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { cliCommand } from "./workspace.js";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import { spawnSync } from "./child.js";
import { ensureWeights, modelEnvironment, modelService, selectModel } from "./local-model.js";
import { memroHome } from "./home.js";
import { readCredentials, writeCredentials } from "./keychain.js";

// Pin the multi-platform release manifest so a fresh stack gets local-init.
const DEFAULT_IMAGE = "ghcr.io/memrohq/memro:0.1.15@sha256:085c4856e2e0ef1e3ea786cc3d626a090bbce3ecce7a745b95eea4664ab2752d";

function serverImage(saved, env) {
  const image = saved ? saved.image : env.MEMRO_LOCAL_IMAGE || DEFAULT_IMAGE;
  if (typeof image !== "string" || !/^[a-zA-Z0-9./:@_-]+$/.test(image)) {
    if (saved) throw Error("Restore the original local server image before reconnecting.");
    throw Error("Set MEMRO_LOCAL_IMAGE to a trusted Memro server build with local-init.");
  }
  return image;
}

export function composeSpec({ image, password, port }, selection = { choice: "keywords" }, env = {}) {
  const spec = {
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
          FILE_STORAGE_PATH: "/data/files", ...modelEnvironment(selection, env),
          EMBEDDING_QUERY_TIMEOUT_MS: "500",
        },
        depends_on: { db: { condition: "service_healthy" } },
        healthcheck: { test: ["CMD", "wget", "-qO-", "http://127.0.0.1:8081/health"], interval: "2s", retries: 45 },
      },
    },
    volumes: { database: {}, files: {} },
  };
  if (selection.choice === "local") {
    spec.networks = { models: { internal: true } };
    spec.services.backend.networks = ["default", "models"];
    spec.services.embedder = modelService();
  }
  if (selection.choice === "ollama" && process.platform === "linux") {
    spec.services.backend.extra_hosts = ["host.docker.internal:host-gateway"];
  }
  return spec;
}

function runDocker(args, options) {
  const result = spawnSync("docker", args, { ...options, encoding: "utf8", stdio: "pipe" });
  if (result.error?.code === "ENOENT") throw Object.assign(Error("Install Docker with Compose v2 to run the local server."), { code: "ENOENT" });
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

function requireLocalDocker(env, docker, options) {
  const endpoint = env.DOCKER_HOST && !env.DOCKER_CONTEXT ? env.DOCKER_HOST :
    docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], options);
  if (!/^(unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/.test(endpoint)) throw Error("Select a local Docker socket to keep Memro on this computer.");
}

function readSettings(state) {
  if (!fs.existsSync(state)) return null;
  let saved;
  try { saved = read(state); } catch { /* Keep raw JSON and credentials out of errors. */ }
  if (!saved || (!/^memro-[0-9a-f]{16}$/.test(saved.project) || !Number.isInteger(saved.port) ||
      saved.port < 20000 || saved.port >= 49000 || !/^[A-Za-z0-9_-]{43}$/.test(saved.password))) {
    throw Error("Invalid local server settings. Restore the original local server settings before continuing.");
  }
  return saved;
}

// Discovery is read-only. Check the context before speaking to a daemon.
export function localServerOption({ env = process.env, home = memroHome(env), docker = runDocker } = {}) {
  const state = path.join(home, ".memro", "stack", "settings.json");
  const active = path.join(home, ".memro", "credentials.json");
  let connection;
  if (fs.existsSync(active)) {
    try { connection = read(active); } catch { /* Refuse to overwrite unreadable credentials. */ }
    if (connection?.mode === "local" && !connection.local_stack) {
      return { available: false };
    }
    if (!connection?.local_stack) throw Error("Keep the existing connection or use a separate MEMRO_HOME.");
  }
  let saved;
  try { saved = readSettings(state); } catch (err) {
    if (connection) throw err;
    return { available: false, reason: err.message };
  }
  if (connection && connection.local_stack !== saved?.project) {
    throw Error("Restore the original local server settings before reconnecting.");
  }
  try { serverImage(saved, env); } catch (err) {
    if (connection) throw err;
    return { available: false, reason: err.message };
  }
  try {
    const options = { cwd: home, env: { ...env, COMPOSE_DISABLE_ENV_FILE: "1" }, timeout: 1500 };
    requireLocalDocker(env, docker, options);
    docker(["compose", "version", "--short"], options);
    docker(["info", "--format", "{{.ServerVersion}}"], options);
  } catch (err) {
    if (connection) throw Error("Start Docker to reconnect to your local server.");
    return { available: false, reason: err.code === "ENOENT" ? "Docker is not installed." : "Docker is unavailable on this computer." };
  }
  return { available: true, active: !!connection, saved: saved && (saved.embeddings || "keywords") };
}

// The caller owns tool selection and the feature flags for each tool.
// Wait for local-init to succeed before installing hooks or MCP entries.
export async function runLocalUp({ targets, scope, cwd, embeddings, install, notify }, options = {}) {
  if (targets.length && typeof install !== "function") throw Error("Missing local tool installer.");
  const message = await localStack("up", { ...options, choice: embeddings, notify });
  const installed = targets.length ? install({ targets, scope, cwd, preserveRemote: true }) : 0;
  return { message, installed };
}

// Both the pinned server and newer multi-model builds keep one vector per
// memory and model. Ask only for aggregate counts, scoped to the local owner.
// psql quotes variables as SQL literals. No API key or memory text is needed.
const coverageSQL = `BEGIN READ ONLY;
SET LOCAL statement_timeout = '3s';
SELECT count(e.memory_id), count(*), count(DISTINCT e.dims)
FROM memories m
LEFT JOIN memory_embeddings e ON e.memory_id=m.id
  AND e.tenant_id=m.tenant_id AND e.agent_id=m.agent_id
  AND e.model=:'model' AND e.dims>0 AND e.dims=vector_dims(e.embedding)
  AND (:'width'::int=0 OR e.dims=:'width'::int)
WHERE m.tenant_id='00000000-0000-0000-0000-000000000000' AND m.agent_id=:'agent';
COMMIT;
`;

function coverage(compose, agent, model, width) {
  const unavailable = "Index coverage unavailable.";
  if (typeof agent !== "string" || !/^[0-9a-f]{64}$/.test(agent)) return unavailable;
  try {
    const output = compose(["exec", "-T", "db", "psql", "-XqAt", "-U", "postgres", "-d", "postgres",
      "-v", "ON_ERROR_STOP=1", "-v", "agent=" + agent, "-v", "model=" + model, "-v", "width=" + width],
    { input: coverageSQL, timeout: 5000 });
    if (!/^\d+\|\d+\|\d+$/.test(output)) return unavailable;
    const [ready, total, widths] = output.split("|").map(Number);
    if (!Number.isSafeInteger(total) || ready > total || widths !== Number(ready > 0)) return unavailable;
    if (!total) return "No local memories yet.";
    return ready + " of " + total + " memories indexed · " + Math.floor(100 * ready / total) +
      "% coverage · " + (total - ready) + " remaining.";
  } catch { return unavailable; }
}

function searchStatus(config, backend, running, compose, agent) {
  const choice = config.embeddings || "keywords";
  if (choice === "keywords") return "Using keyword search.";
  if (!["local", "ollama", "openai", "voyage"].includes(choice)) return "Unknown embedding configuration.";
  if (!backend?.EMBEDDING_PROVIDER) return `Using keyword search. Run ${cliCommand()} local up to retry ` + choice + ".";
  const external = choice === "openai" || choice === "voyage";
  const model = backend.EMBEDDING_MODEL || (external && config.image === DEFAULT_IMAGE
    ? (choice === "voyage" ? "voyage-3" : "text-embedding-3-small") : "");
  const info = external ? "Memory and query text goes to " + choice + ". API charges may apply."
    : choice === "local" ? "36.8 MB weights · on this computer." : "Local Ollama · on this computer.";
  const state = choice === "local" && !running.includes("embedder")
    ? `Local embedder stopped. Keyword search available. Run ${cliCommand()} local up to retry.`
    : "Keyword fallback available.";
  if (typeof model !== "string" || !/^[a-zA-Z0-9._:-]{1,128}$/.test(model)) return [info, state, "Index coverage unavailable."].join("\n");
  const width = { local: 384, ollama: 0, openai: 1536, voyage: 1024 }[choice];
  return ["Configured for " + choice + " (" + model + ").", info, state, coverage(compose, agent, model, width)].join("\n");
}

export async function localStack(action, { home = memroHome(), env = process.env, docker = runDocker, ...modelOptions } = {}) {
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
  try { return await manage(action, home, env, docker, modelOptions); }
  finally { fs.unlinkSync(lock); }
}

async function manage(action, home, env, docker, optionsModel = {}) {
  const root = path.join(home, ".memro");
  const dir = path.join(root, "stack");
  const state = path.join(dir, "settings.json");
  const active = path.join(root, "credentials.json");
  const parked = path.join(dir, "credentials.json");
  if (!["up", "down", "status"].includes(action)) throw Error("Unknown local stack action");
  if (action !== "up" && !fs.existsSync(state)) return "Local server is not configured.";
  if (action === "up" && (env.MEMRO_API_KEY || env.MEMRO_API_URL)) throw Error("Unset MEMRO_API_KEY and MEMRO_API_URL before starting a local server.");
  const saved = readSettings(state);
  const ownsActive = () => {
    try { return !!saved && read(active).local_stack === saved.project; } catch { return false; }
  };
  if (action === "up" && fs.existsSync(active) && !ownsActive()) {
    throw Error("An existing Memro connection was found. Use a separate MEMRO_HOME for local setup.");
  }
  const image = serverImage(saved, env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith("COMPOSE_")));
  childEnv.COMPOSE_DISABLE_ENV_FILE = "1";
  const options = { cwd: dir, env: childEnv, timeout: 10000 };
  requireLocalDocker(env, docker, options);
  const config = saved || { project: "memro-" + randomBytes(8).toString("hex"), port: randomInt(20000, 49000), password: token(), image };

  const api = "http://127.0.0.1:" + config.port;
  const spec = path.join(dir, "compose.json");
  const compose = (args, extra = {}) => docker(["compose", "--project-name", config.project, "--file", spec, ...args], { ...options, ...extra });
  if (action === "status") {
    if (!fs.existsSync(spec)) return "Local server setup incomplete.";
    const running = compose(["ps", "--services", "--filter", "status=running"]).split(/\s+/);
    if (!running.includes("backend") || !running.includes("db")) return "Local server stopped or incomplete.";
    const summary = "Local server running at " + api + ".";
    const creds = readCredentials(active, false);
    if (creds?.local_stack !== config.project || creds.api_url !== api) {
      return summary + ` Local credentials inactive. Run ${cliCommand()} local up to finish setup.`;
    }
    let backend;
    try { backend = read(spec).services.backend.environment; }
    catch { return summary + " Cannot read the local search configuration."; }
    return summary + "\n" + searchStatus(config, backend, running, compose, creds.agent_id);
  }
  if (action === "down") {
    if (ownsActive()) fs.renameSync(active, parked);
    if (fs.existsSync(spec)) compose(["down"], { timeout: 90000 });
    return "Stopped local Memro. Data volumes preserved.";
  }
  const { choice, discover, choose, weights = ensureWeights, notify = () => {} } = optionsModel;
  const previous = saved && (saved.embeddings || "keywords");
  if (previous && choice && previous !== choice) throw Error("This installation already has an embedding choice. Changing models needs a rebuild.");
  let selection = await selectModel({ choice: previous || choice, env, discover, choose, preferredModel: saved?.ollamaModel });
  config.embeddings = selection.choice;
  if (!saved || (selection.model && !config.ollamaModel)) {
    if (selection.model) config.ollamaModel = selection.model;
    fs.writeFileSync(state + ".new", JSON.stringify(config), { mode: 0o600 });
    fs.renameSync(state + ".new", state);
  }
  if (selection.choice === "ollama" && config.ollamaModel && config.ollamaModel !== selection.model) {
    selection = { choice: "keywords" };
  }
  if (selection.choice === "openai" || selection.choice === "voyage") {
    notify("Using " + selection.choice + " sends memory text off this machine and can incur API charges.");
  }
  if (!modelEnvironment(selection, env).EMBEDDING_PROVIDER) selection = { choice: "keywords" };
  const current = ownsActive() ? active : parked;
  if (!fs.existsSync(current)) {
    if (fs.existsSync(spec)) throw Error("Restore the original local Memro credentials before restarting.");
    writeCredentials(parked, { local_stack: config.project, api_url: api, api_key: "memro_sk_" + token() });
  }
  const creds = readCredentials(current);
  if (creds?.local_stack !== config.project || creds.api_url !== api || !creds.api_key) throw Error("Unlock the original local Memro credentials to continue.");
  const writeSpec = () => {
    fs.writeFileSync(spec + ".new", JSON.stringify(composeSpec(config, selection, env)), { mode: 0o600 });
    fs.renameSync(spec + ".new", spec);
  };
  if (selection.choice === "local") {
    try {
      await weights(dir);
      writeSpec();
      compose(["up", "-d", "--wait", "--wait-timeout", "90", "embedder"], { timeout: 300000 });
    } catch {
      if (fs.existsSync(spec)) {
        try { compose(["rm", "--stop", "--force", "embedder"], { timeout: 30000 }); } catch { /* model may not exist */ }
      }
      notify("Local model unavailable. Continuing with keywords. Run local up to retry.");
      selection = { choice: "keywords" };
    }
  }
  writeSpec();
  compose(["up", "-d", "--wait", "--wait-timeout", "100", "backend"], { timeout: 300000 });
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
  const mode = selection.choice === "keywords" ? "keyword search" : selection.choice + " with keyword fallback";
  return "Local Memro running at " + api + " (" + mode + `). Run ${cliCommand()} board to see agents.`;
}
