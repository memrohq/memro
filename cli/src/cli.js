// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { discoverCoordinator } from "./coordinator-discovery.js";
import { CoordinatorError, coordinatorFetch, checkReceipt } from "./coordinator-response.js";
import { execFile, execFileSync, spawnSync } from "./child.js";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { memroHome } from "./home.js";
import { createHmac, randomUUID } from "node:crypto";
import { updateNotice } from "./update-check.js";
import { orcaCli, runOrca, herdrAgent, listHerdr, sameHerdrProcess, shortSessionId, t3Installed } from "./workspace.js";

import { autoUpdateHooks, checkHooks, installHookFiles, installLocalMCP, BOARD_COMMAND_TARGETS, installBoardCommand, removeBoardCommand, CLIENTS, HOOK_FILE, HOOK_TARGETS, KEY_ENV, allowMemoryTools, findClient, hasHooks, installHooks, onPath, removeHooks, removeMemoryTools, startProblem, withSession } from "./clients.js";
import { readState, idleTurn, idleSession, currentStatus } from "./status.js";
import { hasPendingMemories, needsMigration, openLightStore, pendingTransfer, requireSqlite, sqliteAvailable, sqliteMessage } from "./light-store.js";
import { localFile, memoryFile, memoryMaxChars, memoryTooLong, readLocal } from "./local.js";
import { board, installedMemrod, run } from "./run.js";
import { RULES_HEADER, addRules, brokenRules, herdrOf, appOf, whereOf, pinProject, projectOf, readRules, repoOf, repoIdentity, rulesFile, rulesFor, untagged, workingKey } from "./hook.js";
import { contractCheck, encodePlan, normalizePlanPaths, planFileOrder, planLeaseIdentity, planAdvice, planRepoKey, planRoots } from "./plan.js";
import { allowWorktree as coordinationAllowWorktree, rangeOverlaps, rangesBetween } from "./conflicts.js";
import { conversationID } from "./conversation-id.js";
import { features, setupReview } from "./setup-review.js";
import { BACK, pick, pickOne, promptText } from "./picker.js";
import { boardVersion, claimMachine, openAgentPRs, renderAgents, renderConflicts, renderMachines, renderQueue, terminalLabel } from "./board.js";
import { codexTrusts, diagnose, hookHealth, localTimeline, keyScope, probeBoard, readServer } from "./doctor.js";
import { offlineBlock, installInstructions, uninstallInstructions } from "./instructions.js";
import * as ui from "./ui.js";
import { sshCommand } from "./ssh.js";
import { connectSSH } from "./ssh-setup.js";
import { landTestCommand, runLandChecks } from "./landtest.js";
import { landDone, landCheckContext } from "./landdone.js";
import { githubPRState, normalizeTaskPaths, overlapLines, syncTaskPRs, taskCommand } from "./tasks.js";
import { answer, askLine, login, personToken } from "./person.js";
import { summaryLines } from "./summary.js";
import { skillsCommand } from "./skills.js";
import { deviceApprovalQR } from "./qr.js";
import { KEYCHAIN, keyStorage, keychain, readCredentials, removeCredentials, sameAPI, writeCredentials } from "./keychain.js";

const ENVIRONMENTS = {
  prod: "https://api.memro.co",
  staging: "https://api-staging.memro.co",
  local: "http://localhost:8081",
};

const CREDENTIALS = () => path.join(memroHome(), ".memro", "credentials.json");
const SSH_SESSION = () => path.join(memroHome(), ".memro", "ssh-session.json");

const HELP = `memro-cli — connect your AI tools to Memro memory

Usage
  memro quickstart [codex|claude]
                             Connect one tool locally and see a memory recalled in a new session
  npx memro-cli init         Keep this repo's rules in .memro/rules.md, no account:
                             add the hooks that save the rules you state, show them
                             to every agent and warn when an edit breaks one
  npx memro-cli connect      Sign in and add Memro to Claude Code, Codex, Cursor,
                             Antigravity, OpenCode, Gemini CLI, VS Code, Windsurf and Claude Desktop
                             --no-qr prints the approval link without a QR code
  npx memro-cli connect --ssh <host> [--agent codex|claude|...] [--dry-run]
                             Set up another machine over SSH using your SSH config
  memro offline --yes             Set up local memory for detected tools, no account
  npx memro-cli tour         Save a rule and hand off a real edit in a private workspace
  npx memro-cli demo         Try memory and file coordination with temporary data
  npx memro-cli connect --offline
                             Requires Node 22.13+ with node:sqlite. No account needed.
                             Agents on this machine see each other, get file conflict
                             warnings and can exchange messages.
  npx memro-cli mcp          Serve offline memory and coordination over stdio
  npx memro-cli remember "<fact>"
                             Keep a fact for this project (on this machine when offline)
  npx memro-cli recall [--ids] [--sources] [--why] [--token-budget N] <query>
                             Show matching memories. Add --sources for origin, --why for match details.
  memro share --team <id> --project <id> | --topic <name> | --all
                             Preview personal memories, then confirm or undo a batch
  npx memro-cli status       Show the connected account and configured tools
  memro --version            Show CLI, hooks, coordinator and last known npm release
  memro update [--check]     Update the global CLI and existing hooks, or just check npm
  npx memro-cli doctor       Check each tool: which config it uses, its key, and
                             whether the Memro server accepts it
  npx memro-cli disconnect   Remove Memro from your tools and forget the key
  npx memro-cli machines     List reporting machines, hook versions and agent counts
  memro agent list           Local coordinator snapshot as JSON
  memro agent inspect <id>   Session state, current task and file claims
  memro agent wait <id> --until blocked|idle|working|completed|failed|stopped|disconnected
  memro events --watch       Live runtime transitions as JSON lines
  npx memro-cli agents [--full]  Show active work by machine. Add --full for all files and results.
  npx memro-cli conflicts    Show predicted overlaps by agent pair, file and line
  npx memro-cli login         Sign in as yourself (an emailed code), to approve, deny
                             and review from the CLI; reuses the desktop app's sign-in
  npx memro-cli approve <agent>
                             Allow what an agent is waiting for you to approve
  npx memro-cli deny <agent> [reason]
                             Refuse it; the reason goes to the agent as its instruction
  npx memro-cli board --web   Private read-only dashboard for offline mode
  npx memro-cli board --why   List holders, machines and lease expirations
  npx memro-cli board         A live board in the terminal: agents by machine, the
                             message feed, and a chat line to message an agent
  npx memro-cli board --queue <owner/repo> [--target <branch>] [--task-repo <id>]
                             Show a read-only snapshot of the proposed PR test order
  npx memro-cli timeline <session>
                             What one agent was told, claimed, warned about and did
  npx memro-cli summary [--since 12h]
                             What every agent did: PRs, tests, tasks, conflicts, cost
  npx memro-cli plan <paths...>
                             Declare the directories or modules this worktree expects to change
  npx memro-cli release <file>
                             Free a file an agent left held (a closed or crashed
                             window), by its name in \`agents\`, e.g. memro/README.md
  npx memro-cli allow [folder] [--minutes N]
                             Approve git writes by other agents into a worktree a
                             live agent owns, for 10 minutes (when Memro blocked one)
  npx memro-cli claim <resource> [--shared|--advisory] [--minutes N] [--reason "..."]
                             Hold a shared resource your agents and teammates use,
                             such as port/3000@laptop, migration/0054 or
                             deploy/staging: exclusive (default) waits for nobody
                             else to hold it; shared allows many but no exclusive
                             holder; advisory only lets others know
  npx memro-cli migration claim DIR [NUMBER] --from SESSION [--minutes N]
                             Reserve the next offline migration prefix or an exact number
  npx memro-cli migration renew|release|merge DIR NUMBER LEASE_ID --from SESSION
                             Renew, free or permanently consume a reservation
  npx memro-cli unclaim <resource>
                             Let go of a resource you claimed
  npx memro-cli send <agent> <message> [--urgent] [--wait <seconds>]
                             Message an agent (a name from \`agents\`); Claude Code
                             and Codex read it at the next prompt, tool call or stop;
                             --urgent stops its next tool call so it reads it first
                             --wait checks for client pickup for 1 to 120 seconds
  npx memro-cli note <text> [--kind decision|question|tried]
                             Add a line to this task's working memory (default:
                             a decision); kept as a project memory when the task ends
  npx memro-cli embeddings list
                             Check local embedding options without downloading a model
  npx memro-cli embeddings status
                             Show Light search settings and how many notes have vectors
  npx memro-cli embeddings rebuild
                             Rebuild Light vectors with the installed model or local Ollama
  npx memro-cli embeddings use keywords
                             Use keywords only, keeping notes and existing model files
  npx memro-cli embeddings use local --model <name> [--yes]
                             Switch the Light model and rebuild its index in the background
  npx memro-cli local up [--embeddings local|ollama|keywords|openai|voyage]
  npx memro-cli local down|status
                             Manage the single-user Docker server on this computer
                             Check Docker index coverage with embeddings status
  npx memro-cli local on|off|status
                             Coordinate this machine's agents locally: claims take
                             milliseconds and only a summary syncs to Memro
  npx memro-cli local on --fast  Experimental offline Blood coordinator (keyword search only)
  npx memro-cli local share on|off
                             Whether what each agent is doing syncs (file names always do)
  npx memro-cli local tasks on|off
                             Whether an agent that is idle or finishes its turn
                             starts its next assigned task (off by default; it shows a notice)
  npx memro-cli local remote on|off
                             Whether you can prompt this machine's agents, and answer
                             Claude Code's permission prompts, from your other
                             devices (off by default; teammates never can)
  npx memro-cli rules        List this repo's rules (.memro/rules.md), the ones every
                             agent here is shown at each prompt
  npx memro-cli rules edit <n> <text>
                             Replace rule <n> (a number from \`rules\`) with <text>
  npx memro-cli rules delete <n>
                             Delete rule <n>, so agents stop seeing it
  npx memro-cli rules import Move rules saved in your Memro account into .memro/rules.md
  npx memro-cli skills       List your agent skills; \`skills sync\` installs them in
                             Claude Code, Codex and Hermes (--team: your team's too)
  npx memro-cli skills add <name|folder> [--topic <name>]
                             Save a skill's SKILL.md so your other tools get it
  npx memro-cli skills share <name> --reason "<why>" | remove <name>
  npx memro-cli task done <id> [--pr <url>] [--commit <sha>] [--cancel]
                             Finish a board task by hand (or cancel it); task link
                             <id> <pr-url> finishes it automatically when the PR
                             merges or closes, which task sync, new and check notice
  npx memro-cli listen --adapter ./trusted-adapter.mjs
                             Receive inbox messages in a trusted local tool
  npx memro-cli run <claude|codex> "<task>"
                             Start an agent on a task in a new git worktree; its
                             permission prompts go to your phone and desktop, and
                             you answer with yes, no or an instruction
                             (--here: in this checkout; --listen: when done, stay
                             idle and take the next memro send as a new turn;
                             -- <flags>: the agent's own)
  npx memro-cli task add "<title>" --repo <repo> [--base <branch|commit>] --brief <text|@file> [--after <id|pr:repo#n>]
                             [--paths a,b] [--assign <session|person:UUID|any:codex|any:claude>] [--review human|agent|none]
                             [--reviewer <user-UUID>] [--machine <hostname|workspace:id>]
                             [--test <command>] [--requires-tool codex|claude]
                             [--requires-repo <repo>] [--requires-can-commit]
  npx memro-cli task new "<title>" --brief "<text>" --paths a,b [--repo <repo>] [--assignee <x>] [--machine <name>] [--anyway]
  npx memro-cli task assign <id> <assignee> [--machine <name>]
  npx memro-cli task check "<title>" --paths a,b [--repo <repo>] [--brief <text>]
  npx memro-cli task suggest <id>   Show idle handoff candidates without assigning work
  npx memro-cli task list [--repo <repo>] [--state <state>] [--assignee <id>] [--count] [--all]
                             Show task totals by state. Use --count to omit details.
  npx memro-cli task show|answer|approve|changes <id> [text]
  npx memro-cli task graph [--repo <repo>]
  npx memro-cli task queue --repo <owner/repo> [--target <branch>] [--task-repo <id>] [--check | --replay <new-dir> [--after-merge <PR>] [--verify-image sha256:<id>]]
                             Preview GitHub PR order, dependencies and overlaps.
                             --check rehearses merges with local Git objects.
                             --replay writes a local rebased bundle and review diffs.
                             --after-merge refreshes children of a merged PR locally.
                             --verify-image tests each candidate in a local container.
  npx memro-cli task recover <id>    Inspect worker activity before deciding
  npx memro-cli task recover <id> --action retry|resume|cancel --attempt-id <id> [--note <text>]
                             Answers, reviews and recovery need a human session token in
                             $MEMRO_HUMAN_SESSION_TOKEN; agent API keys are rejected.
  npx memro-cli ssh <workspace>
                             Open a certificate-authenticated shell through the
                             existing host tunnel; --config adds OpenSSH hosts
  npx memro-cli land         From a git worktree: rebase this branch on the main
                             checkout's branch and fast-forward it, one agent at
                             a time, showing what landed before you; use --base
                             <branch> for a stacked PR base, and --test "<cmd>"
                             (or .memro/land-test) for tests after project checks
                             on the combined result. --done also removes
                             the clean landed worktree and its local branch

Options
  --project                  Configure the current project instead of global tools
  --scope <user|project>     Configuration scope: "user" (default) or "project"
  --client <ids>             Only these tools, comma-separated (${CLIENTS.map((c) => c.id).join(", ")})
  --key <key>                Use a specific API key (memro_sk_...) instead of saved credentials
  --env-key                  Claude Code and Codex read the key from $MEMRO_API_KEY
                             instead of storing it in their config (safe to commit)
  --inline-project-key       Allow a raw API key in project config files
  --yes, -y                  Don't ask: use every detected tool
  --import-rules             Save AGENTS.md and CLAUDE.md bullets to project memory
                             (sent to your account unless offline)
  --no-instructions          Don't add the "use Memro automatically" note to
                             the tools' instructions (CLAUDE.md, AGENTS.md…)
  --no-hooks                 Skip agent reporting and file coordination hooks
  --no-memory                Skip the memory tools (coordination only)
  --tools lite|developer|full
                             Offline clients with hooks start on Lite. Hosted
                             coding tools start on Developer and Claude Desktop
                             starts on Lite. Developer adds manual coordination.
  --staging | --local        Use staging or a local server instead of Memro Cloud
  --api <url>                Use a specific Memro API (self-hosted)
  --from <agent>             With send: who the message is from (default: you)
`;

export function parseArgs(argv) {
  if (argv[0] === "offline") argv = ["connect", "--offline", ...argv.slice(1)];
  const opts = { command: null, clients: null, yes: false, api: null, apiExplicit: false, instructions: true, hooks: true, memory: true, scope: null, key: null, envKey: false, args: [], from: null, base: null, here: false, listen: false, passthrough: [] };
  let projectFlag = false;
  let scopeFlagValue = null;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--" && opts.command === "run") {
      opts.passthrough = argv.slice(i + 1); // the agent's own flags
      break;
    } else if (a === "--full" && opts.command === "agents") {
      opts.full = true;
    } else if (a === "--embeddings" && opts.command === "local") {
      opts.embeddings = argv[++i];
      if (!opts.embeddings || !["keywords", "local", "ollama", "openai", "voyage"].includes(opts.embeddings)) {
        throw Error("Choose --embeddings keywords|local|ollama|openai|voyage");
      }
    } else if (a === "--adapter" && opts.command === "listen") {
      if (opts.adapter || !argv[i + 1] || argv[i + 1].startsWith("-")) throw Error("Pass one trusted local .mjs adapter.");
      opts.adapter = argv[++i];
    } else if (a === "--here" && opts.command === "run") {
      opts.here = true;
    } else if (a === "--listen" && opts.command === "run") {
      opts.listen = true;
    } else if (a === "--client" || a === "--clients") {
      opts.clients = (argv[++i] || "").split(",").map((s) => s.trim()).filter(Boolean);
    } else if (a === "--yes" || a === "-y") {
      opts.yes = true;
    } else if (a === "--import-rules" && ["connect", "init"].includes(opts.command)) {
      opts.importRules = true;
    } else if (a === "--no-instructions") {
      opts.instructions = false;
    } else if (a === "--wait" && opts.command === "send") {
      const seconds = argv[++i];
      if (!/^[1-9]\d{0,2}$/.test(seconds) || Number(seconds) > 120) throw Error("--wait needs 1 to 120 seconds.");
      opts.waitSeconds = Number(seconds);
    } else if (a === "--urgent" && opts.command === "send") {
      opts.urgent = true;
    } else if (a === "--offline" && (opts.command === "connect" || opts.command === "init")) {
      opts.offline = true;
    } else if (a === "--email" && opts.command === "login") {
      opts.email = argv[++i];
    } else if (a === "--ssh" && opts.command === "connect") {
      opts.sshHost = argv[++i];
      if (!opts.sshHost || opts.sshHost.startsWith("-")) throw new Error("--ssh needs a host or user@host");
    } else if (a === "--agent" && opts.command === "connect") {
      opts.sshAgent = argv[++i];
      if (!opts.sshAgent || opts.sshAgent.startsWith("-")) throw new Error("--agent needs an agent name");
    } else if (a === "--dry-run" && opts.command === "connect") {
      opts.sshDryRun = true;
    } else if (a === "--from") {
      opts.from = argv[++i];
      if (!opts.from || opts.from.startsWith("-")) throw new Error("--from needs an agent name");
    } else if (a === "--no-hooks") {
      opts.hooks = false;
    } else if (a === "--no-memory") {
      opts.memory = false;
    } else if (a === "--tools") {
      opts.tools = argv[++i];
      if (!["lite", "developer", "full"].includes(opts.tools)) throw new Error("--tools needs lite, developer or full");
    } else if (a === "--no-qr" && opts.command === "connect") {
      opts.noQR = true;
    } else if (a === "--inline-project-key" && opts.command === "connect") {
      opts.inlineProjectKey = true;
    } else if (a === "--env-key") {
      opts.envKey = true;
    } else if (a.startsWith("--") && opts.command === "skills" && ["--team", "--project", "--reason", "--topic"].includes(a)) {
      opts.args.push(a);
    } else if (opts.command === "share" && ["--project", "--topic", "--all", "--team", "--confirm", "--undo"].includes(a)) {
      opts.args.push(a);
      if (a !== "--all") opts.args.push(argv[++i] || "");
    } else if (a === "--project") {
      projectFlag = true;
    } else if (a === "--scope") {
      const val = (argv[++i] || "").toLowerCase().trim();
      if (!val || val.startsWith("-")) throw new Error("--scope requires a value ('user' or 'project')");
      if (val !== "user" && val !== "project") throw new Error(`Invalid scope "${val}". Must be "user" or "project".`);
      if (scopeFlagValue && scopeFlagValue !== val) {
        throw new Error(`Conflicting scope arguments: specified both "--scope ${scopeFlagValue}" and "--scope ${val}".`);
      }
      scopeFlagValue = val;
    } else if (a === "--key") {
      opts.key = argv[++i];
      if (!opts.key || opts.key.startsWith("-")) throw new Error("--key requires an API key (memro_sk_...)");
    } else if (a === "--test" && opts.command !== "task") {
      opts.test = argv[++i];
      if (!opts.test) throw new Error("--test needs the command that runs your tests, such as \"npm test\"");
    } else if (a === "--done" && opts.command === "land") {
      opts.done = true;
    } else if (a === "--base" && opts.command !== "task") {
      opts.base = argv[++i];
      if (!opts.base || opts.base.startsWith("-")) throw new Error("--base needs the branch this stacked PR is based on");
    } else if (a === "--staging") {
      opts.api = ENVIRONMENTS.staging;
      opts.apiExplicit = true;
    } else if (a === "--local") {
      opts.api = ENVIRONMENTS.local;
      opts.apiExplicit = true;
    } else if (a === "--api") {
      opts.api = argv[++i];
      if (!opts.api || opts.api.startsWith("-")) throw new Error("--api needs a URL, e.g. --api https://memro.example.com");
      opts.apiExplicit = true;
    } else if (a === "--config" && opts.command === "ssh") {
      opts.sshConfig = true;
    } else if (a === "--proxy" && opts.command === "ssh") {
      opts.sshProxy = true;
    } else if (a === "--help" || a === "-h") {
      opts.command = "help";
    } else if (!opts.command) {
      opts.command = a;
    } else if ((a === "--shared" || a === "--advisory" || a === "--exclusive") && opts.command === "claim") {
      opts.mode = a.slice(2);
    } else if (a === "--minutes" && opts.command === "migration") {
      opts.minutes = argv[++i];
      if (!opts.minutes) throw Error("--minutes needs a value");
    } else if ((a === "--minutes" || a === "--reason") && opts.command === "claim") {
      opts[a.slice(2)] = argv[++i];
    } else if (a === "--token-budget" && opts.command === "recall") {
      const value = argv[++i];
      if (!/^\d+$/.test(value) || Number(value) < 16 || Number(value) > 1000000) {
        throw Error("Expected a token budget from 16 to 1000000.");
      }
      opts.tokenBudget = Number(value);
    } else if (a === "--web" && opts.command === "board") {
      opts.web = true;
    } else if (a === "--why" && ["board", "agents", "recall"].includes(opts.command)) {
      opts.why = true;
    } else if (a === "--sources" && opts.command === "recall") {
      opts.sources = true;
    } else if (a === "--ids" && opts.command === "recall") {
      opts.ids = true;
    } else if (opts.command === "board" && ["--queue", "--target", "--task-repo"].includes(a)) {
      const value = argv[++i];
      if (!value || value.startsWith("-")) throw new Error(a + " needs a value");
      opts.args.push(a === "--queue" ? "--repo" : a, value);
    } else if (a === "--since" && opts.command === "summary") {
      opts.since = argv[++i];
    } else if (["agent", "events", "send", "note", "rules", "local", "embeddings", "run", "release", "plan", "ssh", "claim", "unclaim", "migration", "task", "allow", "timeline", "approve", "deny", "remember", "recall", "skills"].includes(opts.command)) {
      opts.args.push(a);
    } else {
      throw new Error(`Unexpected argument: ${a}`);
    }
  }

  if (projectFlag && scopeFlagValue === "user") {
    throw new Error('Conflicting scope arguments: cannot combine "--project" with "--scope user".');
  }
  if (opts.offline && opts.sshHost) throw new Error("Offline setup cannot use --ssh.");
  if (opts.sshDryRun && !opts.sshHost) throw new Error("--dry-run needs `connect --ssh <host>`.");

  if (opts.inlineProjectKey && opts.envKey) throw new Error("Choose either --env-key or --inline-project-key.");
  opts.scopeExplicit = projectFlag || Boolean(scopeFlagValue);
  opts.scope = projectFlag ? "project" : (scopeFlagValue || "user");
  opts.api = checkURL((opts.api || process.env.MEMRO_API_URL || ENVIRONMENTS.prod).replace(/\/+$/, ""), "API");
  return opts;
}

export function taskListText(result, countOnly = false, all = false) {
  const tasks = Array.isArray(result) ? result : result?.tasks || result?.items;
  if (!Array.isArray(tasks)) return null;
  const states = new Map();
  for (const { state } of tasks) {
    if (state) states.set(state, (states.get(state) || 0) + 1);
  }
  const summary = [`${tasks.length} task${tasks.length === 1 ? "" : "s"}`,
    ...Array.from(states, ([state, n]) => `${n} ${state}`)].join(" · ");
  if (countOnly || !tasks.length) return summary;
  const finished = task => ["completed", "cancelled"].includes(task.state);
  const rank = task => ["running", "claimed", "landing"].includes(task.state) ? 0
    : finished(task) ? 3 : ["ready", "queued"].includes(task.state) ? 2 : 1;
  const visible = tasks.filter(task => all || !finished(task)).sort((a, b) => rank(a) - rank(b));
  if (!visible.length) return summary;
  return summary + "\n" + visible.map((task) => [
    `${task.state ? "[" + task.state + "] " : ""}${task.title || "Untitled task"}${task.id ? ` (${task.id})` : ""}`,
    task.paths?.length && `  Paths: ${task.paths.join(", ")}`,
    task.assignee && `  Assignee: ${task.assignee}`,
    task.machine && `  Machine: ${task.machine}`,
    ...(task.state === "needs_attention" && /^tsk_[a-zA-Z0-9]+$/.test(task.id) ? [`  Needs attention. Inspect with memro task recover ${task.id}`] : []),
  ].filter(Boolean).join("\n")).join("\n");
}

export async function taskOverlapCommand(argv, { api, key, cwd = process.cwd(), session = "", fetchImpl = fetch, out = console.log, prState = githubPRState } = {}) {
  const [verb, ...args] = argv;
  if (verb !== "new" && verb !== "check") throw new Error(`Unknown task overlap command "${verb || ""}". Use new or check.`);
  if (!api || !key) throw new Error("Task commands need a connected Memro account.");
  const title = args.shift();
  if (!title || title.startsWith("--")) throw new Error(`Usage: memro task ${verb} "<title>" --paths a,b`);
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    if (name === "--anyway" && verb === "new") {
      options.allow_duplicate = true;
      continue;
    }
    const allowed = verb === "new" ? ["--paths", "--repo", "--brief", "--assignee", "--machine", "--pr"] : ["--paths", "--repo", "--brief"];
    if (!allowed.includes(name)) throw new Error(`Unexpected task ${verb} argument: ${name}`);
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
    if (name === "--paths") options.paths = value;
    else if (name === "--repo") options.repo = value;
    else if (name === "--brief") options.brief = value;
    else if (name === "--assignee") options.assignee = value;
    else if (name === "--machine") options.machine = value;
    else if (name === "--pr") options.pr = value;
  }
  options.repo ||= repoIdentity(cwd);
  if (!options.repo) throw new Error("Couldn't determine this checkout's Memro repo; pass --repo <repo>.");
  options.paths = normalizeTaskPaths(options.paths, options.repo);
  if (!options.paths.length) throw new Error(`task ${verb} needs --paths a,b`);
  if (verb === "new" && !options.brief?.trim()) throw new Error("task new needs a non-empty --brief <text>");
  if (options.pr && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(options.pr)) throw new Error("--pr needs a GitHub pull request URL");
  let peers = [];
  // Tasks whose PR already merged or closed are finished first, so they never count as overlaps (#324).
  try {
    const finished = await syncTaskPRs({ api, key, repo: options.repo, fetchImpl, prState,
      onTasks(tasks) {
        const now = Date.now();
        peers = tasks.filter(t => t.repo === options.repo && ["claimed", "running"].includes(t.state)
          && t.attempt?.worker?.session && Date.parse(t.attempt.lease_expires_at) > now)
          .map(t => ({ session: t.attempt.worker.session, title: t.title, paths: normalizePlanPaths(t.paths) }));
      },
    });
    for (const t of finished) out(`${t.state === "completed" ? "Completed" : "Cancelled"} ${t.id}: ${t.title} (its PR ${t.state === "completed" ? "merged" : "closed"})`);
  } catch {
    // Best effort: without gh or the network the check still runs.
  }
  const body = { repo: options.repo, title, ...(options.brief ? { brief: options.brief } : {}), paths: options.paths };
  if (verb === "new" && options.assignee) body.assignee = options.assignee;
  if (verb === "new" && options.machine) body.machine = options.machine;
  if (verb === "new" && options.allow_duplicate) body.allow_duplicate = true;
  const route = verb === "check" ? "/coordination/tasks/overlaps" : "/coordination/tasks";
  const response = await fetchImpl(`${api}${route}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, ...(session ? { "X-Session-Id": session } : {}), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = { message: raw }; }
  if (verb === "new" && response.status === 409 && data?.error === "possible duplicate work") {
    const lines = overlapLines(data.overlaps || []);
    if (lines.length) out(lines.join("\n"));
    throw new Error("Possible duplicate work. Rerun with --anyway if this is really separate work.");
  }
  if (!response.ok) throw new Error(data?.message || data?.error || `Memro API returned ${response.status}`);
  const check = contractCheck({ paths: options.paths, title, session, peers });
  if (verb === "check") {
    const lines = overlapLines(data?.overlaps || []);
    if (lines.length || !check) out(lines.length ? lines.join("\n") : "No overlapping work found.");
  } else {
    if (options.pr && data?.id) {
      const linked = await fetchImpl(`${api}/coordination/tasks/${encodeURIComponent(data.id)}`, {
        method: "PUT", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ pr_url: options.pr }),
      });
      if (!linked.ok) out(`Created the task, but couldn't link ${options.pr}; run \`memro task link ${data.id} ${options.pr}\`.`);
    }
    const lines = [`Created task ${data?.id || "unknown"}: ${data?.title || title}`, ...overlapLines(data?.overlaps || [])];
    out(lines.join("\n"));
  }
  if (check) out(check);
  return data;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** API keys travel with every request, so remote servers must use HTTPS. */
export function checkURL(url, what) {
  let u;
  try { u = new URL(url); } catch { throw new Error(`Invalid ${what} URL: ${url}`); }
  if (u.protocol === "https:" || (u.protocol === "http:" && LOCAL_HOSTS.has(u.hostname))) return url;
  throw new Error(`The ${what} URL must use https:// (plain http is only allowed for localhost): ${url}`);
}

const OFFLINE_ROUTES = new Set(["/coordination/claim", "/coordination/release", "/coordination/handoff", "/coordination/active", "/coordination/intent", "/coordination/message-receipts", "/search", "/memory"]);
const offline = (creds = loadCredentials()) => creds?.mode === "local" && !process.env.MEMRO_API_KEY;
// What the saved file says, whatever key the environment holds.
const savedOffline = () => readCredentials(CREDENTIALS(), false)?.mode === "local";

const restartOffline = "When agents are idle, run `memro local off`, then `memro local on`, then `memro doctor`.";

/** The local coordinator for an offline machine, started if it isn't running. */
async function offlineCoordinator({ installed = false, signal } = {}) {
  // The installed observer also serves signed-in accounts on Node 18.
  const localOnly = !installed || savedOffline();
  if (localOnly) requireSqlite();
  const env = { ...process.env, MEMRO_HOME: memroHome() };
  // An observer cannot choose the saved account's daemon credentials.
  if (installed) {
    for (const key of Object.keys(env)) if (/^MEMRO_API_(KEY|URL)$/i.test(key)) delete env[key];
  }
  return discoverCoordinator(() => {
    if (!installed) return fileURLToPath(new URL("./local.js", import.meta.url));
    const hooks = path.dirname(HOOK_FILE());
    const script = path.join(hooks, "memro-local.mjs");
    if (!fs.existsSync(script)) installHookFiles(hooks);
    return script;
  }, { verify: installed, localOnly, signal, env });
}

/** Offline: coordination routes come from this machine; anything that needs an
 * account says so instead of reaching the network. Sign-in routes still work,
 * so `memro connect` can upgrade the machine. */
async function offlineRequest(route, method, json, signal, headers = {}) {
  if (!OFFLINE_ROUTES.has(route.split("?")[0])) {
    return { ok: false, status: 503, data: { message: "This machine is offline-only (memro connect --offline). Run `npx memro-cli connect` to use an account." } };
  }
  if (route === "/coordination/intent" && json?.receipt_requested &&
      (json.intent.length > 2000 || json.session_id.length > 200)) {
    throw Error("Offline pickup tracking requires a shorter message or sender ID. No message was sent.");
  }
  const saving = method === "POST" && route === "/memory";
  if (saving && memoryTooLong(json.content)) {
    return { ok: false, status: 400, data: { message: "Content exceeds the 10,000 character limit. Split it into smaller memories." } };
  }
  const target = await offlineCoordinator({ signal });
  signal?.throwIfAborted();
  // Older coordinators silently slice by UTF-16 units. Never send them
  // a valid Unicode memory they cannot store intact.
  if (saving && json.content.length > memoryMaxChars && target.memoryMaxChars !== memoryMaxChars) {
    return { ok: false, status: 409, data: { message: "Restart the updated local coordinator before saving this long Unicode memory. " + restartOffline } };
  }
  const res = await coordinatorFetch(target.url + route, {
    method,
    headers: { ...(headers["X-Session-Id"] && { "X-Session-Id": headers["X-Session-Id"] }), Authorization: `Bearer ${target.token}`, ...(json ? { "Content-Type": "application/json" } : {}) },
    body: json ? JSON.stringify(json) : undefined,
    // A durable save may wait on disk. Give it the same budget as local MCP.
    signal: signal || AbortSignal.timeout(saving ? 30_000 : 3000),
  }, route, json);
  const data = await res.json().catch(() => null);
  if (res.ok && method === "POST") checkReceipt(route, json, data);
  return { ok: res.ok, status: res.status, data };
}

async function request(api, route, { method = "GET", json, key, headers = {}, signal, checkout = process.cwd() } = {}) {
  if (!key && !route.startsWith("/auth/") && offline()) return offlineRequest(route, method, json, signal, headers);
  const repoID = route.startsWith("/coordination/") ? repoIdentity(checkout) : "";
  if (repoID && route.startsWith("/coordination/active") && !/[?&]repo_id=/.test(route)) {
    route += (route.includes("?") ? "&" : "?") + "repo_id=" + encodeURIComponent(repoID);
  }
  if (repoID && json && route.startsWith("/coordination/") && !json.repo_id) {
    json = { ...json, repo_id: repoID, repo_name: repoOf(checkout) };
  }
  let res;
  try {
    res = await fetch(api + route, {
      method, signal,
      headers: { ...headers, ...(json ? { "Content-Type": "application/json" } : {}), ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: json ? JSON.stringify(json) : undefined,
    });
  } catch (err) {
    throw new Error(`Couldn't reach ${api} (${err.cause?.code || err.message})`);
  }
  const text = await res.text();
  let data;
  // Other agents and teammates write much of what comes back, and it is printed
  // here: terminal escapes and control characters go (newlines and tabs stay).
  try { data = text ? JSON.parse(text, (_, v) => (typeof v === "string" ? printable(v) : v)) : null; } catch { data = { message: printable(text) }; }
  return { ok: res.ok, status: res.status, data };
}

/** The server's approval link, if it's safe to open: https (http only on this computer)
 * on the API's own site. Otherwise "". */
export function approvalLink(link, api) {
  let u, a;
  try { u = new URL(link); a = new URL(api); } catch { return ""; }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (!(u.protocol === "https:" || (u.protocol === "http:" && local)) || u.username || u.password) return "";
  const site = (host) => host.split(".").slice(-2).join(".");
  return site(u.hostname) === site(a.hostname) ? u.href : "";
}

export const printable = (text) => String(text).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

function openBrowser(url) {
  if (process.env.MEMRO_NO_BROWSER) return;
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]]
    // Not through cmd.exe, where & | ^ in a URL would run as commands.
    : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : ["xdg-open", [url]];
  execFile(cmd, args, () => { /* if it fails the URL is printed anyway */ });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** RFC 8628 device login: returns { api_key, agent_id, api_url, mcp_url }. */
async function deviceLogin(api, { noQR = false } = {}) {
  const platform = process.platform === "darwin" ? "macOS" : process.platform === "win32" ? "Windows" : "Linux";
  const hostname = os.hostname().replace(/\.local$/, "").slice(0, 38);
  const client_name = `Memro CLI (${platform}) on ${hostname}`.slice(0, 60);
  const start = await request(api, "/auth/device/code", { method: "POST", json: { client_name } });
  if (!start.ok) throw new Error(`Couldn't start sign-in: ${start.data?.message || start.status}`);
  const { device_code, user_code, verification_uri_complete, expires_in, interval } = start.data;
  const link = approvalLink(verification_uri_complete, api);

  ui.info("Sign in to Memro");
  ui.line(`Your code: ${ui.c.bold(user_code)}`);
  if (link) {
    const qr = await deviceApprovalQR(link, { columns: process.stdout.columns || 0, noQR });
    if (qr.qr) process.stdout.write(qr.qr.endsWith("\n") ? qr.qr : `${qr.qr}\n`);
    else if (qr.reason === "narrow") ui.line(ui.c.dim("Terminal too narrow for QR; use the approval link below."));
    ui.line(ui.c.dim(`Approval link: ${link}`));
    ui.line(ui.c.dim("Approve it in the browser. The code is still required to confirm."));
    openBrowser(link);
  } else {
    ui.line(ui.c.dim(`The server's approval link isn't on ${new URL(api).host}, so it wasn't opened. Approve the code in your Memro dashboard.`));
  }

  const deadline = Date.now() + (expires_in || 600) * 1000;
  let wait = (interval || 3) * 1000;
  process.stdout.write(`${ui.bar()}  ${ui.c.dim("Waiting for approval…")}`);
  while (Date.now() < deadline) {
    await sleep(wait);
    let res;
    try {
      res = await request(api, "/auth/device/token", { method: "POST", json: { device_code } });
    } catch {
      continue; // a dropped connection: keep polling until the code expires
    }
    if (res.ok) {
      process.stdout.write(` ${ui.c.green("approved")}\n`);
      checkURL(res.data.mcp_url, "MCP");
      return res.data;
    }
    const code = res.data?.error;
    if (code === "authorization_pending") continue;
    if (code === "slow_down") { wait += 2000; continue; }
    if (res.status >= 500 || res.status === 429) { wait = Math.min(wait * 2, 30_000); continue; }
    process.stdout.write("\n");
    if (code === "expired_token") throw new Error("The code expired. Run `npx memro-cli connect` again.");
    throw new Error(`Sign-in failed: ${res.data?.message || code || res.status}`);
  }
  process.stdout.write("\n");
  throw new Error("Timed out waiting for approval. Run `npx memro-cli connect` again.");
}

function saveCredentials(creds) {
  const file = CREDENTIALS();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeCredentials(file, creds);
}

/** The saved credentials, with the key read from the keychain when it is there.
 * Only `memro connect` moves a key into the keychain (#284): other programs
 * that read credentials.json (the desktop app) must not lose it under them. */
function loadCredentials() {
  return readCredentials(CREDENTIALS());
}

export async function workspaceSSHSession(opts, { file = SSH_SESSION(), requestFn = request, prompt = promptText, environment = process.env } = {}) {
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* sign in below */ }
  let token = environment.MEMRO_SESSION_TOKEN || (saved?.api_url === opts.api ? saved.token : null);
  if (token) {
    const who = await requestFn(opts.api, "/auth/whoami", { key: token });
    if (who.ok && who.data?.auth === "session") return token;
    if (environment.MEMRO_SESSION_TOKEN) throw new Error("MEMRO_SESSION_TOKEN is not a valid Memro session");
    token = null;
  }

  ui.info("Sign in to Memro for workspace SSH");
  ui.line(ui.c.dim("This uses your normal Memro account session; an API key cannot open an SSH tunnel."));
  const email = (await prompt(`${ui.bar()}  Memro email: `)).trim();
  if (!email) throw new Error("Email is required to sign in for workspace SSH");
  const started = await requestFn(opts.api, "/auth/login", { method: "POST", json: { email } });
  if (!started.ok) throw new Error(`Couldn't send a sign-in code: ${started.data?.message || started.status}`);
  const code = (await prompt(`${ui.bar()}  Email code: `)).trim();
  if (!code) throw new Error("A sign-in code is required");
  const verified = await requestFn(opts.api, "/auth/verify", { method: "POST", json: { email, code } });
  if (!verified.ok || typeof verified.data?.token !== "string") {
    throw new Error(`Memro sign-in failed: ${verified.data?.message || verified.status}`);
  }
  const who = await requestFn(opts.api, "/auth/whoami", { key: verified.data.token });
  if (!who.ok || who.data?.auth !== "session") throw new Error("Memro did not return a valid dashboard session");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ api_url: opts.api, token: verified.data.token }, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  return verified.data.token;
}

export function isGitTracked(dir = process.cwd()) {
  try {
    return fs.existsSync(path.join(dir, ".git")) ||
      execFileSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir, stdio: "ignore" }) !== null;
  } catch {
    return false;
  }
}

/** The home folder or the filesystem root: never a project. */
export function isHomeOrRoot(dir) {
  // Compare real paths: git reports /private/var/… where HOME says /var/…,
  // and C:/Users/name where Windows may give the 8.3 C:\Users\NAME~1. The
  // native realpath expands short names; Windows paths ignore case.
  const real = (p) => {
    let r;
    try { r = fs.realpathSync.native(path.resolve(p)); } catch { r = path.resolve(p); }
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  const d = real(dir);
  return d === real(memroHome()) || d === real(path.parse(d).root);
}

export function resolveProjectRoot(startDir = process.cwd()) {
  try {
    const toplevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: startDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (toplevel && fs.existsSync(toplevel) && !isHomeOrRoot(toplevel)) {
      return toplevel;
    }
  } catch {
    // Git not available or not inside a work tree
  }

  // Walk up checking for project boundary markers
  let curr = path.resolve(startDir);
  const homeDir = path.resolve(memroHome());
  while (true) {
    // Stop if we reach user's home directory: home folder is never a project root
    if (curr === homeDir) break;

    if (
      fs.existsSync(path.join(curr, ".git")) ||
      fs.existsSync(path.join(curr, "CLAUDE.md")) ||
      fs.existsSync(path.join(curr, "package.json")) ||
      fs.existsSync(path.join(curr, "go.mod")) ||
      fs.existsSync(path.join(curr, "Cargo.toml")) ||
      fs.existsSync(path.join(curr, "pyproject.toml"))
    ) {
      return curr;
    }
    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }

  return path.resolve(startDir);
}

export function ensureGitIgnored(filePath, projectRoot) {
  const rel = path.relative(projectRoot, filePath);
  const pattern = "/" + rel.split(path.sep).join("/");

  // Check if git considers it ignored already
  try {
    execFileSync("git", ["check-ignore", "-q", rel], { cwd: projectRoot, stdio: "ignore" });
    return { ignored: true, added: false };
  } catch {
    // Not ignored or git not found
  }

  // Check if .gitignore already has this pattern
  const gitignorePath = path.join(projectRoot, ".gitignore");
  try {
    const text = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, "utf8") : "";
    const lines = text.split("\n").map((l) => l.trim());
    if (lines.includes(pattern) || lines.includes(pattern.slice(1)) || lines.includes(pattern + "/") || lines.includes(pattern.slice(1) + "/")) {
      return { ignored: true, added: false };
    }
    const dirPart = rel.split(path.sep)[0];
    if (lines.includes(`/${dirPart}/`) || lines.includes(`/${dirPart}`) || lines.includes(`${dirPart}/`) || lines.includes(dirPart)) {
      return { ignored: true, added: false };
    }

    const addition = (text && !text.endsWith("\n") ? "\n" : "") +
      `# Memro MCP configuration (contains API key)\n${pattern}\n`;
    fs.writeFileSync(gitignorePath, text + addition);
    return { ignored: true, added: true };
  } catch {
    return { ignored: false, added: false };
  }
}

function selectClients(ids, scope = "user", cwd = process.cwd()) {
  if (!ids) return CLIENTS.filter((c) => c.detect({ scope, cwd }) && c.supportsScope(scope));
  return ids.map((id) => {
    const c = findClient(id);
    if (!c) throw new Error(`Unknown client "${id}". Known: ${CLIENTS.map((x) => x.id).join(", ")}`);
    if (!c.supportsScope(scope)) throw new Error(`${c.name} does not support ${scope} scope.`);
    return c;
  });
}

/**
 * Which tools to configure: --client wins; --yes takes every detected tool;
 * otherwise the user picks in a list with detected tools pre-selected.
 * Returns null when the user cancels or nothing can be asked.
 */
async function chooseTargets(opts, cwd = process.cwd(), { back = false, previous } = {}) {
  const scope = opts.scope || "user";
  const supported = CLIENTS.filter((c) => c.supportsScope(scope));
  if (opts.clients) return selectClients(opts.clients, scope, cwd);
  const detected = new Set(supported.filter((c) => c.detect({ scope, cwd })));
  if (opts.yes) return [...detected];
  if (!interactive()) {
    ui.warn("Not a terminal: pass --yes (every detected tool) or --client <ids>.");
    return null;
  }
  // Installed tools first, then the rest, each in catalogue order.
  const ordered = [...supported.filter((c) => detected.has(c)), ...supported.filter((c) => !detected.has(c))];
  const picked = await pick(
    [
      ...ordered.map((c) => ({ label: c.name, hint: detected.has(c) ? "" : "not installed", checked: previous?.includes(c) ?? detected.has(c), client: c })),
      ...(opts.memory ? [{
        label: "Teach tools to use Memro automatically",
        hint: "notes in CLAUDE.md, AGENTS.md…",
        summary: "+ instructions",
        checked: opts.instructions,
        option: "instructions",
      }] : []),
    ],
    { title: scope === "project" ? "Which tools should use Memro in this project?" : "Which tools should use Memro?", back },
  );
  if (!picked || picked === BACK) return picked;
  if (opts.memory) opts.instructions = picked.some((p) => p.option === "instructions");
  return picked.filter((p) => p.client).map((p) => p.client);
}

const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);
const host = (url) => url.replace(/^https?:\/\//, "");

/** Rules without an account: the hooks in every detected tool that has them,
 * and the repo's .memro/rules.md. */
async function init(opts) {
  const cwd = process.cwd();
  const scope = opts.scope || "user";
  const targets = (opts.clients ? selectClients(opts.clients, scope, cwd) : CLIENTS.filter((c) => c.supportsScope(scope) && c.detect({ scope, cwd })))
    .filter((c) => HOOK_TARGETS[c.id]);
  ui.intro("Memro init", "rules for your agents, no account");
  ui.gap();
  if (!targets.length) return ui.outro("No tool with hooks found (Claude Code, Codex, Cursor, Gemini CLI, OpenCode).");
  const width = Math.max(...targets.map((c) => c.name.length)) + 2;
  for (const c of targets) {
    try {
      ui.ok(c.name.padEnd(width), formatPath(installHooks({ scope, cwd, tool: c.id }), scope, cwd));
    } catch (err) {
      ui.fail(c.name.padEnd(width), err.message);
    }
  }
  const file = rulesFile(cwd);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, RULES_HEADER);
  }
  ui.gap();
  ui.outro(
    `Rules go in ${path.relative(cwd, file)}. Tell an agent one ("never…", "always…"), or add a line yourself.`,
    "Put the thing to avoid in backticks (never use `Intl` in cart code) and agents are warned when an edit uses it.",
    "Restart your tools to load the hooks. Commit the file to share the rules.",
    "★ Find Memro useful? A star helps others find it: https://github.com/memrohq/memro",
  );
}

function enableLocalCoordination() {
  const settings = readLocal();
  fs.mkdirSync(path.dirname(localFile()), { recursive: true });
  fs.writeFileSync(localFile(), JSON.stringify({ ...settings, enabled: true }, null, 2) + "\n", { mode: 0o600 });
}

// Finish a legacy writer's last save before migrating its snapshot. Fresh
// profiles stay empty until the coordinator opens the database.
async function prepareOffline() {
  requireSqlite();
  if (!needsMigration(memoryFile())) return;
  const { stopCoordinator } = await import("./local-fast.js");
  await stopCoordinator(readLocal());
  openLightStore(memoryFile()).close();
}

/** Transfer only SQLite rows. Each acknowledged batch has a durable checkpoint. */
export async function importOffline(creds, { requestFn = request, file = memoryFile(), local = readLocal(), kill = process.kill, out = ui.line } = {}) {
  const stopFirst = needsMigration(file) && Number.isSafeInteger(local.pid) && local.pid > 1;
  if (stopFirst) {
    if (local.pid === process.pid) throw Error("Cannot import while this process is writing offline memories.");
    try {
      kill(local.pid, "SIGTERM");
      const deadline = Date.now() + 3000;
      while (kill(local.pid, 0)) {
        if (Date.now() >= deadline) throw Error("Offline coordinator is still running. Retry connect after it stops.");
        await sleep(25);
      }
    } catch (err) {
      if (err.code !== "ESRCH") throw err;
    }
  }
  const transfer = pendingTransfer(file);
  const memories = transfer?.memories ?? [];
  let moved = 0;
  try {
    for (let i = 0; i < memories.length; i += 500) {
      const items = memories.slice(i, i + 500).filter((m) => typeof m?.content === "string" && m.content.trim()).map((m) => ({
        content: m.content, memory_type: m.memory_type || "semantic",
        ...(m.project_id ? { project_id: m.project_id } : { scope: "global" }),
        ...(m.created_at ? { document_date: m.created_at } : {}),
        ...(m.session_id && { session_id: m.session_id }),
        metadata: { source: "offline", ...(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(m.id) && { offline_id: m.id }), ...(m.saved_by && { agent_session: m.saved_by }) },
      }));
      if (!items.length) continue;
      const res = await requestFn(creds.api_url, "/memories/batch", { method: "POST", key: creds.api_key, json: { memories: items } });
      if (!res.ok) throw new Error(`Couldn't move offline memories to your account (${moved} of ${memories.length} moved): ${res.data?.message || res.data?.error || res.status}`);
      transfer.acknowledge(i + 500);
      moved += items.length;
    }
  } finally { transfer?.close(); }
  if (!stopFirst && local.pid) { try { kill(local.pid, "SIGTERM"); } catch { /* already stopped */ } }
  out(moved ? `Moved ${moved} offline ${moved === 1 ? "memory" : "memories"} into your account.` : "This machine now syncs to your account.");
  return moved;
}

// The tool set a tool already uses, so connecting again keeps a lite or full choice.
export function toolsIn(file) {
  try {
    // Hosted entries predating the profile flag used developer on reconnect.
    // Only a new entry should receive the current client-specific default.
    const url = readServer(file)?.url;
    return url ? new URL(url).searchParams.get("tools") || "developer" : null;
  } catch { return null; }
}

// A connect step that asks its own question again.
const AGAIN = Symbol("again");

const codexHooksNote = (hooked, mode) =>
  hooked.has("codex") ? ["In Codex, run /hooks once and approve Memro to enable " + (mode === "messages" ? "messages." : "coordination.")] : [];

// One receipt per local profile across tools, worktrees and reconnects.
// Exclusive creation also prevents simultaneous setups from asking twice.
function firstSetupNotice(file) {
  try {
    fs.writeFileSync(path.join(memroHome(), ".memro", file), "", { flag: "wx", mode: 0o600 });
    return true;
  } catch { return false; } // Already shown or state unavailable. Setup still succeeded.
}

function inviteStar() {
  if (!firstSetupNotice("connect-star-shown")) return;
  process.stdout.write(ui.c.dim("   ★ A GitHub star helps more developers like you discover Memro.\n     https://github.com/memrohq/memro") + "\n\n");
}

function connectSummary(opts, interactiveSetup, clean) {
  const hooked = new Set();
  return {
    hooked,
    warn(message) {
      clean = false;
      ui.warn(message);
    },
    finish(count, targets) {
      if (!count) {
        if (targets.length) ui.report("Run npx memro-cli doctor for details.");
        return ui.outro("No tool was configured.");
      }
      const verified = clean && count === targets.length;
      ui.gap();
      if (verified) ui.ok("Configuration verified");
      else ui.report("Setup needs attention. Run npx memro-cli doctor for details.");
      // Static next steps and links must remain readable on narrow terminals.
      const restart = count === targets.length && count <= 3
        ? new Intl.ListFormat("en").format(targets.map(c => c.name))
        : count === 1 ? "the configured tool" : "your configured tools";
      ui.report(ui.c.bold(`Restart ${restart} to load Memro.`));
      for (const note of codexHooksNote(hooked, opts.hookMode)) ui.report(note);
      if (verified && interactiveSetup && opts.memory && firstSetupNotice("connect-memory-tip-shown")) {
        ui.gap();
        ui.report("After restart, paste this into your agent");
        ui.report("Ask me how to run tests in this project. Save my answer in Memro for this project, then recall it and show me what you found.");
      }
      ui.outro(verified ? "Setup complete." : "Review the warnings above.");
      if (verified && interactiveSetup) inviteStar();
    },
  };
}

// A locked or unavailable keychain still belongs to a configured account.
// Never replace the reference just because the key itself couldn't be read.
function hasAccountKey(opts, saved) {
  return Boolean(saved?.api_key || saved?.api_key_store === KEYCHAIN || process.env.MEMRO_API_KEY || opts.key);
}

function keepAccount(opts) {
  ui.warn("This machine is connected to a Memro account; offline mode would replace it.");
  if (opts.key || process.env.MEMRO_API_KEY) ui.line("Retry without --key or MEMRO_API_KEY to set up offline mode.");
  else ui.line("Keep the account, or run `npx memro-cli disconnect` first.");
  return ui.outro("Account settings kept.");
}

async function importProjectRules(opts, cwd, creds, warn) {
  if (!opts.importRules || !opts.memory) return;
  const root = resolveProjectRoot(cwd);
  if (isHomeOrRoot(root) || !fs.existsSync(path.join(root, ".git"))) return warn("Rules import needs a Git repository.");
  const project = creds ? repoIdentity(root) : projectOf(root);
  if (!project) return warn("No project identity. Skipped importing rules.");
  const { importRules } = await import("./import-rules.js");
  const count = await importRules({ root, home: memroHome(), project,
    destination: creds ? [opts.api, creds.agent_id] : "local",
    save: async row => {
      const { saved_by, ...memory } = row;
      const res = creds
        ? await request(opts.api, "/memory", { method: "POST", key: creds.api_key, checkout: root,
          json: { ...memory, visibility: "private", metadata: { import_file: saved_by } } })
        : await offlineRequest("/memory", "POST", row);
      return res.ok ? res.data : null;
    } });
  ui.line(`Imported ${count} new project rules from AGENTS.md and CLAUDE.md.`);
}

/** The local MCP server and optional hooks share one machine coordinator. */
async function connectOffline(opts, { targets, scope, cwd, summary }) {
  const existing = readCredentials(CREDENTIALS(), false);
  if (hasAccountKey(opts, existing)) return keepAccount(opts);
  await prepareOffline();
  saveCredentials({ mode: "local" });
  enableLocalCoordination();
  const ok = installLocalTools(opts, { targets, scope, cwd, ...summary });
  if (ok || !targets.length) await importProjectRules(opts, cwd, null, summary.warn);
  ui.gap();
  ui.line(ui.c.dim("No Memro account required."));
  if (opts.memory) {
    const { lightSetupSummary } = await import("./light-search.js");
    const { label, disclosure, invalid } = lightSetupSummary(memoryFile());
    if (invalid) summary.warn(label);
    else ui.report(label);
    if (disclosure) {
      ui.report(disclosure);
      ui.line("To keep search local, switch to keywords");
      ui.command("npx memro-cli embeddings use keywords");
    }
  }
  if (!targets.length) return ui.outro("No tools detected.");
  summary.finish(ok, targets);
}

function setupBoardCommand(c, scope, cwd, warn) {
  if (!BOARD_COMMAND_TARGETS[c.id]) return;
  try {
    const cmd = installBoardCommand({ scope, cwd, tool: c.id });
    if (cmd.status === "kept-own") ui.report(`Kept your custom command in ${formatPath(cmd.file, scope, cwd)}.`);
  } catch (err) {
    warn(`Could not install the board command for ${c.name}. ${err.message}`);
  }
}

function installLocalTools(opts, { targets, scope, cwd, preserveRemote = false, hooked = new Set(), warn = ui.warn }) {
  const width = Math.max(0, ...targets.map((c) => c.name.length)) + 2;
  let ok = 0;
  const stdio = opts.memory && installLocalMCP({ preserveBuild: opts.quickstart });
  for (const c of targets) {
    try {
      const existing = opts.memory || preserveRemote ? readServer(c.file(scope, cwd)) : null;
      if (preserveRemote && existing && !existing.offline) {
        warn(c.name + " already has a remote Memro connection. Leaving it unchanged.");
        continue;
      }
      const register = opts.hooks && HOOK_TARGETS[c.id] && !(opts.hookMode === "messages" && c.id === "windsurf");
      if (register) {
        installHooks({ scope, cwd, tool: c.id, mode: opts.hookMode, preserveBuild: opts.quickstart });
        const health = checkHooks({ scope, cwd, tool: c.id });
        if (health.configured) hooked.add(c.id);
        else {
          warn(`${c.name} · ${health.problem || "hooks are unavailable"}. Automatic coordination is off.`);
          if (!opts.memory) continue;
        }
      }
      let lite = false;
      if (opts.memory) {
        // Never remove manual claims on upgrades or when hooks are unavailable.
        const hook = HOOK_TARGETS[c.id];
        const coordinates = Boolean(hook?.plugin) || Object.keys(hook?.events ?? {}).some(e => /^(pretooluse|beforetool)$/i.test(e));
        const autoLite = opts.hookMode !== "messages" && !preserveRemote && !existing && hooked.has(c.id) && coordinates;
        const keepLite = existing?.profile === "lite" && (!register || hooked.has(c.id));
        lite = opts.tools ? opts.tools === "lite" : keepLite || autoLite;
        const launcher = lite ? { ...stdio, args: [...stdio.args, "--tools=lite"] } : stdio;
        c.add({ stdio: launcher }, { scope, cwd });
        const saved = readServer(c.file(scope, cwd));
        if (!isDeepStrictEqual(saved?.stdio, launcher)) throw Error("Could not verify the local MCP configuration.");
      }
      const file = opts.memory && opts.instructions && c.rules?.(scope, cwd);
      if (file) {
        const block = offlineBlock(!preserveRemote);
        installInstructions(file, { scope, block, frontmatter: c.rulesFrontmatter });
      }
      ok++;
      const kind = opts.hookMode === "messages" ? "messages" : "coordination";
      const what = !opts.memory ? "Local " + kind : hooked.has(c.id) ? "Local memory and " + kind : "Local memory";
      ui.ok(c.name.padEnd(width), what + (lite ? " · Lite" : ""));
      setupBoardCommand(c, scope, cwd, warn);
    } catch (err) {
      ui.fail(c.name.padEnd(width), err.message);
    }
  }
  return ok;
}

async function connect(opts) {
  if (opts.importRules && (!opts.memory || opts.sshHost)) throw Error("--import-rules requires a memory connection in this checkout.");
  if (opts.sshHost) {
    const { api: savedAPI } = account(opts, { keyOptional: true });
    const api = opts.apiExplicit ? opts.api : savedAPI;
    return connectSSH(opts, { api, token: personToken(api), requestFn: request });
  }
  const interactiveSetup = interactive() && !opts.yes && !process.env.CI;
  // A new machine chooses between this computer and an account (#571).
  if (opts.offline && interactive() && !opts.clients) opts.yes = true;
  const ask = interactive() && !opts.yes && !opts.clients;
  const saved = opts.offline ? readCredentials(CREDENTIALS(), false) : loadCredentials();
  const localServer = saved?.local_stack && !opts.apiExplicit && !process.env.MEMRO_API_KEY && !opts.key;
  // Stop before the wizard can discover providers or install a local model.
  if (opts.offline && !localServer && hasAccountKey(opts, saved)) return keepAccount(opts);
  if (opts.offline && !localServer) requireSqlite();
  // An agent shell may have no terminal. Don't run tool discovery or
  // present a cancelled wizard as a successful offline installation.
  if (opts.offline && !opts.yes && !opts.clients && !interactive()) {
    throw Error("No terminal. Run `memro connect --offline --client codex` or pass --yes for all detected tools.");
  }
  const hasAccount = Boolean(localServer || saved?.api_key || process.env.MEMRO_API_KEY || opts.key);
  const askWhere = ask && !opts.offline && !opts.apiExplicit && !hasAccount;
  const offerQuick = askWhere && !saved && !opts.scopeExplicit && opts.memory && opts.hooks
    && !fs.existsSync(path.join(path.dirname(memoryFile()), "light-search.json"));
  ui.intro("Memro connect", opts.offline || localServer ? "On this computer" : askWhere ? "" : host(opts.api));
  ui.gap();
  // The questions run as steps: ←/Backspace goes back one with its answer kept.
  // Nothing is written until the last one, so going back is always safe.
  const askScope = ask && !opts.scopeExplicit;
  const askWhat = ask && opts.memory && opts.hooks;
  const answers = {};
  let scope, cwd, targets;
  const memoryStep = Object.assign(async (back) => {
    memoryStep.asks = false;
    if (answers.quick || !opts.memory || !(opts.offline || localServer)) {
      delete answers.setup;
      return true;
    }
    const { chooseMemorySetup } = await import("./memory-setup.js");
    const setup = await chooseMemorySetup({
      where: "local", previous: answers.setup, backToken: BACK, info: message => ui.info(message),
      choose: async (items, options) => {
        memoryStep.asks = true;
        const result = await pickOne(items, { back, ...options });
        return result === BACK ? BACK : result?.value;
      },
    });
    if (!setup || setup === BACK) {
      delete answers.setup;
      return setup || null;
    }
    answers.setup = setup;
    return true;
  }, { asks: true });
  const steps = [
    askWhere && Object.assign(async (back) => {
      const where = await pickOne([
        ...(offerQuick ? [{ label: "Quick start on this computer", value: "quick",
          hint: "All projects · memory, coordination and messages · keywords · no download · Node 22.13+" }] : []),
        { label: "Only on this computer", hint: "No account. SQLite on Node 22.13+ or a local server", summary: "This computer only", value: "local" },
        { label: "Memro Cloud", hint: `Memory and agents across machines and teammates (${host(opts.api)})`, summary: "Memro Cloud", value: "cloud" },
      ], { title: "Where should Memro run?", back, defaultIndex: opts.offline === false || (opts.offline === undefined && offline()) ? (offerQuick ? 2 : 1) : 0 });
      if (where && where !== BACK) {
        answers.quick = where.value === "quick";
        opts.offline = where.value !== "cloud";
        if (answers.quick) {
          requireSqlite();
          opts.scope = "user";
          opts.memory = opts.hooks = true;
          opts.hookMode = "both";
        }
      }
      return where;
    }, { asks: true }),
    Object.assign(async (back) => {
      if (askScope && !answers.quick) {
        const here = resolveProjectRoot(process.cwd());
        const everywhere = machineWideTools(process.cwd()).length > 0;
        const choice = await pickOne([
          { label: "All my projects", hint: "Adds Memro to your tools globally", summary: "All projects (global)", value: "user" },
          {
            label: "Only this project",
            hint: isHomeOrRoot(here) ? "Run this inside a project folder to use it"
              : everywhere ? `Adds a separate setup for ${tilde(here)}; Memro stays on for all projects` : tilde(here),
            summary: `This project · ${tilde(here)}`,
            value: "project",
          },
        ], { title: "Where should Memro be set up?", back, defaultIndex: opts.scope === "project" ? 1 : 0 });
        if (!choice || choice === BACK) return choice;
        opts.scope = choice.value;
      }
      scope = opts.scope || "user";
      cwd = scope === "project" ? resolveProjectRoot(process.cwd()) : process.cwd();
      if (scope === "project" && isHomeOrRoot(cwd)) {
        ui.warn(`${tilde(cwd)} is not a project folder.`);
        const instead = askScope && await pickOne([
          { label: "Set up for all my projects", summary: "All projects (global)", value: "user" },
          { label: "Cancel", hint: "Run this again inside a project folder", value: "" },
        ], { title: "Set up Memro for all your projects instead?" });
        if (!instead?.value) {
          ui.line("Run this inside a project, or choose “All my projects”.");
          return null;
        }
        opts.scope = scope = "user";
        cwd = process.cwd();
      }
      if (scope === "project" && opts.scopeExplicit) ui.answered("Project", tilde(cwd));
      // Memory belongs to the account, not to a key: every key the account makes
      // reads the same memory, so there is no per-project choice to offer here.
      return true;
    }, { asks: askScope }),
    askWhat && Object.assign(async (back) => {
      if (answers.quick) return true;
      const what = await pick([
        { label: "Memory", hint: "agents remember decisions and rules across sessions and tools", summary: "Memory", checked: answers.memory ?? true, value: "memory" },
        { label: "Coordination", hint: "agents claim files and warn about overlapping edits",
          checked: answers.coordination ?? true, value: "coordination" },
        { label: "Messages", hint: "deliver inbox messages to supported tools",
          checked: answers.messages ?? true, value: "messages" },
      ], { title: "What should Memro do?", back });
      if (!what || what === BACK) return what;
      for (const name of ["memory", "coordination", "messages"]) answers[name] = what.some(w => w.value === name);
      Object.assign(opts, features(what));
      if (opts.memory || opts.hooks) return true;
      ui.warn("Choose at least one feature.");
      return AGAIN;
    }, { asks: true }),
    ask && memoryStep,
    // Choose first, so cancelling never creates an API key.
    Object.assign(async (back) => {
      targets = await chooseTargets(opts, cwd, { back, previous: answers.tools });
      if (!targets || targets === BACK || !ask || !targets.length) return targets;
      answers.tools = targets;
      const supported = targets.filter(c => HOOK_TARGETS[c.id] && (opts.hookMode !== "messages" || c.id !== "windsurf"));
      if (!opts.memory && !supported.length) {
        ui.warn("Choose a tool with hooks for the selected features.");
        return AGAIN;
      }
      answers.unsupportedHooks = opts.hooks && supported.length !== targets.length;
      if (answers.unsupportedHooks) {
        ui.warn("These tools cannot use the selected hooks: " + targets.filter(c => !supported.includes(c)).map(c => c.name).join(", "));
      }
      if (!opts.memory) targets = supported;
      return targets;
    }, { asks: true }),
    ask && Object.assign(async () => {
      if (!targets.length) return true;
      for (const line of setupReview({ opts, setup: answers.setup, targets, localServer, scope })) {
        process.stdout.write(ui.bar() + "  " + line + "\n");
      }
      const action = await pickOne([
        { label: "Set up Memro", value: "setup" },
        { label: "Go back", value: "back" },
      ], { title: "Review setup", back: true });
      return action?.value === "back" ? BACK : action;
    }, { asks: true }),
  ].filter(Boolean);
  // Back returns to the last question actually asked; steps a flag answered rerun silently.
  const previous = (i) => answers.quick && i > 0 && i < steps.length - 1 ? 0 : steps.slice(0, i).findLastIndex((step) => step.asks);
  for (let i = 0; i < steps.length;) {
    const result = await steps[i](previous(i) >= 0);
    if (!result) return ui.cancelled();
    i = result === BACK ? previous(i) : result === AGAIN ? i : i + 1;
  }
  if (!opts.memory && !opts.hooks) return ui.cancelled("Nothing selected. Nothing changed.");
  // Only the confirmed selection counts, even after going back in the wizard.
  const summary = connectSummary(opts, interactiveSetup, !answers.unsupportedHooks);
  // Set up anyway, since the config works once the tool is fixed, but say so now.
  for (const c of targets) {
    const problem = startProblem(c.id);
    if (problem) summary.warn(problem);
  }
  if (!opts.memory) {
    // Coordination runs in hooks: a tool without them would get nothing.
    const skipped = targets.filter((c) => !HOOK_TARGETS[c.id]);
    if (skipped.length && opts.clients) throw new Error(`${skipped.map((c) => c.name).join(", ")} can't coordinate without memory: ${skipped.length === 1 ? "it has" : "they have"} no hooks.`);
    if (skipped.length) summary.warn(`Skipping ${skipped.map((c) => c.name).join(", ")}: coordination needs hooks, which ${skipped.length === 1 ? "it doesn't" : "they don't"} have.`);
    targets.splice(0, targets.length, ...targets.filter((c) => HOOK_TARGETS[c.id]));
  }
  // Coordination only with no tool to coordinate: stop before any sign-in or key.
  if (targets.length === 0 && (!opts.yes || !opts.memory)) return ui.cancelled("No tools selected. Nothing changed.");
  if (answers.setup) {
    // Another session may have connected while these prompts were open.
    if (opts.offline && !localServer && hasAccountKey(opts, readCredentials(CREDENTIALS(), false))) return keepAccount(opts);
    ui.info(answers.setup.disclosure);
    if (answers.setup.storage === "docker") {
      const { runLocalUp } = await import("./local-stack.js");
      const { message, installed } = await runLocalUp({
        targets, scope, cwd, embeddings: answers.setup.embeddings,
        install: options => installLocalTools(opts, { ...options, ...summary }), notify: summary.warn,
      });
      ui.line(message);
      return summary.finish(installed, targets);
    }
    const { configureLight } = await import("./light-search.js");
    const root = path.dirname(memoryFile());
    const config = answers.setup.config;
    try {
      if (config.provider === "local") ui.info("Checking the local model and downloading missing files…");
      await configureLight(root, config);
    } catch (error) {
      if (config.provider !== "local") throw error;
      await configureLight(root, { provider: "keywords" });
      summary.warn("Local model unavailable. Keyword search is enabled. Run connect again to retry.");
    }
  }
  // A running stack has local credentials. Shortcuts and coordination-only
  // setup skip the search picker, but must still stay on this machine.
  if (localServer) {
    const installed = installLocalTools(opts, { targets, scope, cwd, preserveRemote: true, ...summary });
    return summary.finish(installed, targets);
  }
  if (opts.offline) {
    try { return await connectOffline(opts, { targets, scope, cwd, summary }); }
    catch (err) {
      if (!["EACCES", "EPERM", "EROFS"].includes(err.code)) throw err;
      throw Error("Offline setup needs write access to the Memro profile. Retry from a shell with a writable MEMRO_HOME.");
    }
  }

  // Project files may already be tracked. Refuse inline credentials before
  // signing in or moving offline memories, even with --yes.
  const projectEnv = opts.memory && scope === "project" && !opts.inlineProjectKey;
  if (opts.memory && (projectEnv || opts.envKey) && targets.some((c) => c.supportsEnvKey)
      && opts.key && process.env.MEMRO_API_KEY && opts.key !== process.env.MEMRO_API_KEY) {
    throw new Error("--key differs from MEMRO_API_KEY. Set MEMRO_API_KEY to the intended key before connecting and launching your tools.");
  }
  if (projectEnv) {
    const skipped = targets.filter((c) => !c.supportsEnvKey);
    if (skipped.length) {
      const reason = skipped.map((c) => c.name).join(", ") + " would store your API key in project files. Use machine-wide setup or explicitly allow this with --inline-project-key.";
      targets = targets.filter((c) => c.supportsEnvKey);
      if (!targets.length) throw new Error(reason);
      summary.warn("Skipped " + reason);
    }
  }

  ui.info("Join your team first, then choose it on the approval page.");
  ui.line("A team key uses the shared board and the team’s memory sharing policy.");
  let creds = null;
  const wasOffline = offline(loadCredentials());
  const providedKey = opts.key || process.env.MEMRO_API_KEY;
  if (providedKey) {
    const who = await request(opts.api, "/auth/whoami", { key: providedKey });
    if (!who.ok) {
      throw new Error(`The provided API key is not valid (${who.status}) on ${opts.api}`);
    }
    const agentId = who.data?.agent_id || who.data?.id || "unknown";
    const mcpUrl = opts.api === ENVIRONMENTS.prod ? "https://mcp.memro.co/mcp" : `${opts.api}/mcp`;
    creds = { api_url: opts.api, mcp_url: mcpUrl, agent_id: agentId, api_key: providedKey };
    ui.info(`Using the supplied key (${keyScope(who.data).label}) ${ui.c.dim(`(agent ${agentId.slice(0, 12)}…)`)}`);
  } else {
    creds = loadCredentials();
    if (creds?.api_url === opts.api) {
      const who = await request(opts.api, "/auth/whoami", { key: creds.api_key });
      if (who.status === 401 || who.status === 403) creds = null;
      // Anything else (an outage, a rate limit) says nothing about the key;
      // signing in again would mint a second one.
      else if (!who.ok) throw new Error(`Memro API returned ${who.status}. Try again in a moment.`);
      else {
        ui.info(`Signed in ${ui.c.dim(`(agent ${creds.agent_id.slice(0, 12)}…)`)}`);
        const scopeInfo = keyScope(who.data);
        ui.info("Key scope: " + scopeInfo.label);
        if (scopeInfo.hint && interactive() && !opts.yes) {
          const choice = await pickOne([
            { label: "Keep this personal key", value: "keep" },
            { label: "Choose a team on the approval page", value: "team" },
          ], { title: "Which board should this machine use?" });
          if (!choice) return ui.cancelled();
          if (choice.value === "team") creds = null;
        } else if (scopeInfo.hint) ui.info(scopeInfo.hint);
        // A key saved before #284 moves out of the file into the keychain.
        if (creds && creds.api_key_store !== KEYCHAIN && keychain()) {
          saveCredentials(creds);
          if (readCredentials(CREDENTIALS(), false)?.api_key_store === KEYCHAIN) ui.info("Moved your Memro key into the system keychain");
        }
      }
    } else {
      creds = null;
    }
    if (!creds) {
      const res = await deviceLogin(opts.api, { noQR: opts.noQR });
      creds = { api_url: opts.api, mcp_url: res.mcp_url, agent_id: res.agent_id, api_key: res.api_key };
      saveCredentials(creds);
    }
  }
  enableLocalCoordination();
  // A Node 18 account can connect without opening or exporting local notes.
  const pendingMemories = hasPendingMemories(memoryFile());
  if (creds?.api_key && opts.memory && (wasOffline || pendingMemories) && sqliteAvailable()) await importOffline(creds);
  else if (creds?.api_key && (wasOffline || pendingMemories)) {
    // Coordination only: the coordinator restarts to sync with the account.
    const { pid } = readLocal();
    if (pid) { try { process.kill(pid, "SIGTERM"); } catch { /* already stopped */ } }
    if (pendingMemories) ui.line("Offline memories stay on this machine. " + (!sqliteAvailable() ? sqliteMessage + " " : "") + "Run connect again with memory to move them.");
  }
  ui.gap();
  if (opts.hooks && opts.hookMode !== "messages") ui.line(ui.c.dim("Local-first coordination is on. Run npx memro-cli local off to opt out."));

  if (targets.length === 0) {
    ui.warn("No supported tools found for this setup.");
    printManual(creds);
    return ui.outro("Nothing else changed.");
  }

  ui.info(scope === "project" ? `Adding Memro to this project` : "Adding Memro to your tools");
  const conn = { mcpUrl: creds.mcp_url, apiKey: creds.api_key };
  const width = Math.max(...targets.map((c) => c.name.length)) + 2;
  const gitTracked = scope === "project" && isGitTracked(cwd);
  let ok = 0;
  let usedEnvKey = false;
  const { hooked, warn } = summary;
  for (const c of targets) {
    try {
      const envKey = Boolean((projectEnv || opts.envKey) && c.supportsEnvKey);
      if (opts.memory) {
        const mcpUrl = withSession(conn.mcpUrl, c.id, opts.tools || toolsIn(c.file(scope, cwd)));
        c.add({ ...conn, envKey, mcpUrl }, { scope, cwd });
        const saved = readServer(c.file(scope, cwd));
        if (saved?.url !== mcpUrl || !(envKey ? saved.auth.env === KEY_ENV : saved.auth.key === conn.apiKey)) {
          throw Error("Could not verify the saved MCP configuration.");
        }
        usedEnvKey ||= envKey;
      }
      const configFile = c.file(scope, cwd);
      let note = envKey ? `reads $${KEY_ENV}` : "";
      if (opts.memory && !envKey && gitTracked && ensureGitIgnored(configFile, cwd).added) note = "added to .gitignore (holds your key)";
      if (opts.memory) ui.ok(c.name.padEnd(width), `${formatPath(configFile, scope, cwd)}${note ? "  " + note : ""}`);
      if (opts.memory && c.id === "claude-code") {
        try {
          if (allowMemoryTools({ scope, cwd }).length) ui.line(ui.c.dim(`${"".padEnd(width + 3)}remember and recall run without a permission prompt (permissions.allow)`));
        } catch (err) {
          warn(`Could not pre-approve remember and recall: ${err.message}`);
        }
      }
      if (opts.memory && c.id === "codex" && scope === "project" && !codexTrusts(c.file("user", cwd), cwd)) {
        ui.line(ui.c.dim(`${"".padEnd(width + 3)}Codex reads it once you open Codex in this folder and trust it`));
      }
      setupBoardCommand(c, scope, cwd, warn);
      if (HOOK_TARGETS[c.id] && opts.hooks && !(opts.hookMode === "messages" && c.id === "windsurf")) {
        // The hook reads $MEMRO_API_KEY or the saved key, never a --key passed here.
        if (opts.key && !envKey && process.env.MEMRO_API_KEY !== opts.key && loadCredentials()?.api_key !== opts.key) {
          warn("Agent reporting needs the same key in MEMRO_API_KEY or saved Memro credentials.");
        } else {
          const file = installHooks({ scope, cwd, tool: c.id, mode: opts.hookMode });
          const health = checkHooks({ scope, cwd, tool: c.id });
          if (!health.configured) throw Error(health.problem || "Could not verify hooks.");
          hooked.add(c.id);
          if (!opts.memory) usedEnvKey ||= envKey;
          ui.ok((opts.memory ? "" : c.name).padEnd(width), `${formatPath(file, scope, cwd)}  ${opts.hookMode === "messages" ? "messages" : opts.memory ? "agent reporting" : "coordination"}`);
        }
      }
      if (opts.memory && opts.instructions && c.rules) {
        const rulesFile = c.rules(scope, cwd);
        if (rulesFile) {
          const result = installInstructions(rulesFile, { scope, frontmatter: c.rulesFrontmatter });
          const what = result === "kept-own" ? "already mentions Memro" : "use Memro automatically";
          ui.ok("".padEnd(width), `${formatPath(rulesFile, scope, cwd)}  ${what}`);
        }
      }
      if (opts.memory || hooked.has(c.id)) ok++;
    } catch (err) {
      ui.fail(c.name.padEnd(width), err.message);
    }
  }
  if (ok && opts.memory) ui.line(memoryLine(scope, cwd));
  if (ok && creds?.api_key) await importProjectRules(opts, cwd, creds, warn);
  if (usedEnvKey) {
    if (process.env[KEY_ENV] !== conn.apiKey) {
      warn(`Set ${KEY_ENV} to your Memro key before starting those tools.`);
    }
    ui.report(ui.c.dim("Keep your Memro key in your shell profile and out of the repository."));
    ui.gap();
  }
  if (ok) ui.line(ui.c.dim("Manage or revoke the key in the dashboard → API keys."));
  summary.finish(ok, targets);
}

/** Which memory agents in `cwd` use. "Only this project" pins it, so the choice also keeps the memory apart. */
export function memoryLine(scope, cwd) {
  const name = path.basename(cwd);
  if (scope === "project" && !isHomeOrRoot(cwd)) {
    try {
      const { dir, created } = pinProject(cwd);
      return `Memory: kept for ${path.basename(dir)} (${created ? "created" : "uses"} .memro/project${created ? "; commit it so clones share it" : ""})`;
    } catch (err) {
      return `Memory: couldn't write .memro/project (${err.message}); memories here stay global`;
    }
  }
  if (projectOf(cwd)) return `Memory: kept per repo; here, ${name}'s`;
  return "Memory: global here (not a repo). Run `npx memro-cli connect --project` in a folder to keep its memory apart";
}

function printManual(creds) {
  ui.line("Add this MCP server to your tool by hand:");
  ui.line(`URL     ${creds.mcp_url}`);
  ui.line("Header  Authorization: Bearer <the key in ~/.memro/credentials.json>");
  ui.gap();
}

async function status(opts) {
  const creds = loadCredentials();
  const other = otherServer(opts, creds);
  // The local daemon reports the connected account, even when targeting another API.
  const bin = other ? null : installedMemrod();
  if (bin) {
    const result = spawnSync(bin, ["status"], { encoding: "utf8", timeout: 5000 });
    if (result.status === 0) process.stdout.write(result.stdout);
    else if (result.stderr && !result.stderr.includes("unknown command")) console.error(result.stderr.trim());
  }
  const scope = opts.scope || "user";
  const cwd = scope === "project" ? resolveProjectRoot(process.cwd()) : process.cwd();
  const activeKey = opts.key || process.env.MEMRO_API_KEY || (other ? "" : creds?.api_key);
  if (creds && other && !activeKey) throw noKeyFor(opts.api);
  if (!creds && !activeKey) {
    console.log("Not connected. Run `npx memro-cli connect`.");
    return;
  }
  if (offline(creds) && !other && !opts.key) {
    // Nothing to check with a server, and offline mode promises not to contact one.
    const tools = CLIENTS.filter(c => c.supportsScope(scope)).filter((c) => {
      try { return readServer(c.file(scope, cwd))?.offline || (HOOK_TARGETS[c.id] && hasHooks({ scope, cwd, tool: c.id })); } catch { return false; }
    });
    console.log("Mode:   offline only (no account, nothing leaves this machine)");
    console.log(`Config scope: ${scope}`);
    if (scope === "project") console.log(`Root:   ${cwd}`);
    console.log(`Tools:  ${tools.map((c) => c.name).join(", ") || "none"}`);
    return;
  }
  const apiUrl = other ? opts.api : creds?.api_url || opts.api;
  const who = await request(apiUrl, "/auth/whoami", { key: activeKey });
  console.log(`API:    ${apiUrl}`);
  console.log(`MCP:    ${(!other && creds?.mcp_url) || (apiUrl === ENVIRONMENTS.prod ? "https://mcp.memro.co/mcp" : `${apiUrl}/mcp`)}`);
  console.log(`Agent:  ${who.data?.agent_id || (!other && creds?.agent_id) || "unknown"}`);
  // Only a refusal says the key is bad; an outage or a rate limit says nothing about it.
  const refused = who.status === 401 || who.status === 403;
  console.log(`Key:    ${who.ok ? "valid" : refused ? `not valid (${who.status}) — run \`npx memro-cli connect\`` : `couldn't check (the API returned ${who.status}) — try again in a moment`}`);
  console.log(`Config scope: ${scope}`);
  if (who.ok) {
    const info = keyScope(who.data);
    console.log("Key scope: " + info.label);
    if (info.hint) console.log(info.hint);
  }
  if (scope === "project") {
    console.log(`Root:   ${cwd}`);
  }
  const supported = CLIENTS.filter((c) => c.supportsScope(scope));
  const configured = supported.filter((c) => {
    try {
      const targetFile = c.file(scope, cwd);
      const text = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, "utf8") : "";
      return text.includes("memro");
    } catch { return false; }
  });
  console.log(`Tools:  ${configured.map((c) => c.name).join(", ") || "none"}`);
}

/** Whether --api, --local, --staging or $MEMRO_API_URL names a server other than the one this machine is connected to.
 * The hooks follow the variable too; an offline machine ignores it, as they do. */
const otherServer = (opts, creds) => (opts.apiExplicit || (process.env.MEMRO_API_URL && !offline(creds))) && !(creds?.api_key && sameAPI(creds.api_url || ENVIRONMENTS.prod, opts.api));

const noKeyFor = (api) => new Error(`No saved key for ${api}. Pass --key <key>, or run \`npx memro-cli connect --api ${api}\`.`);

/** The key and API for account commands: --key / $MEMRO_API_KEY, else the saved sign-in.
 * A saved key is only ever sent to the server it was made for. */
function account(opts, { keyOptional = false } = {}) {
  const creds = loadCredentials();
  if (otherServer(opts, creds)) {
    const key = opts.key || process.env.MEMRO_API_KEY || "";
    if (!key && !keyOptional) throw noKeyFor(opts.api);
    return { api: opts.api, key, other: true };
  }
  if (offline(creds)) return { api: opts.api, key: "", localMemory: true }; // request() answers from this machine
  const key = opts.key || process.env.MEMRO_API_KEY || creds?.api_key;
  if (!key && !keyOptional) throw new Error("Not connected. Run `npx memro-cli connect`.");
  return { api: creds?.api_url || opts.api, key, localMemory: !!creds?.local_stack && key === creds.api_key };
}

/** Reconcile direct and synced rows without letting history hide a live agent. */
export function agentRows(claims, local = readState, now = Date.now()) {
  const bySession = new Map();
  const row = (s) => bySession.get(s) || bySession.set(s, { status: null, files: [] }).get(s);
  for (const c of claims) {
    if (c.released_at) continue;
    const agent = c.resource.startsWith("agents/");
    const session = c.session_id || c.holder_session || (agent && c.resource.slice(7));
    if (!session) continue;
    const item = row(session);
    if (!agent) {
      if (!item.files.includes(c.resource)) item.files.push(c.resource);
      const host = claimMachine(c);
      const at = Date.parse(c.heartbeat_at || c.created_at) || 0;
      if (host && (!item.holdHost || at > item.holdAt)) {
        item.holdHost = host;
        item.holdAt = at;
      }
      continue;
    }
    const stamp = Date.parse(c.heartbeat_at || c.created_at) || 0;
    // A sync can refresh the primary checkout's lease after a worktree
    // edit. Compare the session's own event clock on the same machine.
    const prev = item.status?.status;
    const event = c.status?.event_at_ms;
    const comparable = prev?.machine && prev.machine === c.status?.machine &&
      Number.isSafeInteger(event) && Number.isSafeInteger(prev.event_at_ms) && event !== prev.event_at_ms;
    if (comparable ? event < prev.event_at_ms : item.status && stamp < item.stamp) continue;
    item.status = { ...c, status: currentStatus(c.status), reason: c.reason || c.intent || c.status?.state || "unknown" };
    item.stamp = stamp;
  }
  for (const [session, item] of bySession) {
    if (!/^[\w-]+:[\w-]+$/.test(session)) continue;
    const remote = item.status?.status;
    if (item.status) {
      // The latest hook can be ahead of a waiting lease during a sync delay.
      // Use only local lifecycle evidence, never the private tool or task text.
      if (remote?.state === "waiting_for_you" && remote.machine === os.hostname()) {
        const { at, status } = local(session);
        if (status?.machine === remote.machine && status.state === "working" &&
            Number.isSafeInteger(status.event_at_ms) && Number.isSafeInteger(remote.event_at_ms) &&
            status.event_at_ms > remote.event_at_ms && Number.isFinite(at) && at <= now && now - at <= 60_000) {
          item.status.status = currentStatus({ ...remote, state:"working" });
          item.status.heartbeat_at = new Date(at).toISOString();
        }
      }
      continue;
    }
    // This is local evidence, never a claim of successful cloud delivery.
    // Only display lifecycle data, even when the cached task is visible.
    if (item.holdHost && item.holdHost.toLowerCase() !== os.hostname().toLowerCase()) continue;
    const { at, status } = local(session);
    if (status?.v !== 1 || status.machine !== os.hostname() || !Number.isFinite(at)
        || now < at || now - at > 60_000 || !["idle", "working", "waiting_for_you"].includes(status.state)) continue;
    item.status = { reason: status.state + " (local hook)", heartbeat_at: new Date(at).toISOString() };
  }
  return bySession;
}

function showHandoffCleanup(event) {
  if (!event?.count || !Number.isFinite(event.at)) return;
  ui.line(`Offline handoff cleanup removed ${event.count} expired notes on ${new Date(event.at).toISOString().slice(0, 10)} (${event.total} total).`);
}

async function boardTarget() {
  const target = await offlineCoordinator();
  // Only disclose the coordinator token after verifying the saved listener.
  const nonce = randomUUID();
  const health = await fetch(target.url + "/health?nonce=" + nonce, {
    signal: AbortSignal.timeout(2000), redirect: "error",
  });
  const proof = createHmac("sha256", target.token).update(nonce).digest("hex");
  if (!health.ok || (await health.json()).proof !== proof) throw Error("Could not verify the local coordinator.");
  return target;
}

async function webBoard() {
  if (!offline()) throw Error("The local web board requires offline mode.");
  const target = await boardTarget();
  const response = await fetch(target.url + "/dashboard/ticket", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(3000),
    headers: { Authorization: "Bearer " + target.token, "Content-Type": "application/json" },
    body: JSON.stringify({ project_id: projectOf() || "" }),
  });
  const data = response.ok && await response.json();
  if (!/^[a-f0-9]{64}$/.test(data?.ticket)) throw Error("Dashboard unavailable. " + restartOffline);
  console.log("Private read-only link for 15 minutes. Do not share it.");
  console.log(target.url + "/dashboard#" + data.ticket);
}

function githubBoardQuery(query) {
  return new Promise(resolve => {
    execFile("gh", ["api", "graphql", "--hostname", "github.com", "-f", "query=" + query],
      { timeout: 1500, maxBuffer: 64 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1" } }, (_, out) => {
        try { resolve(JSON.parse(out).data); } catch { resolve(null); }
      });
  });
}

// An idle tool can still have a running assignment. Check once for the
// whole board and match the exact assigned session, never a tool name.
async function runningAssignments(rows, api, key) {
  if (![...rows.values()].some(row => row.status?.status?.state === "idle")) return;
  const res = await request(api, "/coordination/tasks?state=running", { key, signal: AbortSignal.timeout(1500) }).catch(() => null);
  if (!res?.ok || !Array.isArray(res.data?.tasks)) return;
  for (const task of res.data.tasks) {
    const row = rows.get(task?.assignee);
    if (row?.status?.status?.state === "idle" && task.state === "running") row.runningTask = task.title;
  }
}

/** Use the same session reconciliation for the board views. */
async function agents(opts) {
  const { api, key } = account(opts);
  const res = await request(api, "/coordination/active", { key });
  if (!res.ok) throw new Error(`Memro API returned ${res.status}`);
  if (opts.command === "board") showHandoffCleanup(res.data?.handoff_cleanup);
  const machines = opts.command === "machines";
  const conflicts = opts.command === "conflicts";
  const now = Date.now();
  const claims = (res.data?.claims || []).filter((c) => typeof c.resource === "string"
    && !/^(?:plans\/|agents\/doctor:)/.test(c.resource)
    && (!(machines || conflicts) || c.resource.startsWith("agents/"))
    && !(Date.parse(c.expires_at) <= now));
  if (opts.why) {
    const files = claims.filter(c => !c.resource.startsWith("agents/") && !c.released_at);
    if (!files.length) return console.log("No active file claims.");
    for (const c of files) {
      const machine = claimMachine(c) || (offline() ? os.hostname() : "unknown machine");
      const detail = [c.resource, c.agent !== c.session_id && c.agent, c.session_id, machine,
        "expires " + (c.expires_at || "unknown")].filter(Boolean);
      console.log(detail.map(terminalLabel).join("  ·  "));
    }
    return;
  }
  const rows = agentRows(claims, readState, now);
  if (conflicts) return console.log(renderConflicts(rows));
  if (machines) return console.log(renderMachines(rows, now, await boardVersion()));
  const [openPRs] = opts.full || offline() ? [] : await Promise.all([
    openAgentPRs(rows, githubBoardQuery), runningAssignments(rows, api, key),
  ]);
  console.log(renderAgents(rows, now, { full: opts.full, openPRs }));
}

/** Free a file whatever session holds it. For the person: an agent told a file
 * is taken is told to ask, never to run this. */
async function release(opts) {
  const [file] = opts.args;
  if (!file || file.startsWith("agents/")) throw new Error("Usage: npx memro-cli release <file>  (a file name from `npx memro-cli agents`, e.g. memro/README.md)");
  const { api, key } = account(opts);
  const res = await request(api, "/coordination/active", { key });
  if (!res.ok) throw new Error(`Memro API returned ${res.status}`);
  const held = (res.data?.claims || []).filter((c) => c.resource === file);
  if (!held.length) return console.log(`Nobody holds ${file}.`);
  for (const c of held) {
    const r = await request(api, "/coordination/release", { method: "POST", key, json: { lease_id: c.lease_id, status: "abandoned" } });
    if (!r.ok) throw new Error(`Couldn't release ${file} from ${c.session_id}: ${r.data?.message || r.status}`);
    console.log(`Released ${file} (held by ${c.session_id}).`);
  }
}

/** Who a CLI claim is held as: --from, $MEMRO_SESSION, or this person on this machine. */
const cliSession = (opts) => opts.from || process.env.MEMRO_SESSION || `cli:${os.userInfo().username}@${os.hostname()}`;

// Resources other than files (ADR 0047): agents claim through the MCP tool,
// whose session the hooks fill in; people and scripts use this.
async function claimResource(opts) {
  const [resource] = opts.args;
  if (!resource) throw new Error('Usage: npx memro-cli claim <resource> [--shared|--advisory] [--minutes N] [--reason "..."]');
  const minutes = Number(opts.minutes ?? 15);
  if (!(minutes > 0 && minutes <= 120)) throw new Error("--minutes must be between 1 and 120");
  const { api, key } = account(opts);
  const mode = opts.mode || "exclusive";
  const res = await request(api, "/coordination/claim", { method: "POST", key, json: {
    resource, mode, session_id: cliSession(opts), intent: opts.reason || "", ttl_seconds: Math.round(minutes * 60),
  } });
  if (!res.ok) throw new Error(`Couldn't claim: ${res.data?.message || res.status}`);
  const others = (res.data.holders || []).map((h) => `${h.session} (${h.mode})`).join(", ");
  if (!res.data.granted) {
    process.exitCode = 2;
    const holder = res.data.holder_session || "another agent";
    return console.log(`${resource} is held by ${holder}${res.data.holder_mode ? ` (${res.data.holder_mode})` : ""}` +
      `${res.data.intent ? `: ${untagged(res.data.intent)}` : ""}. Try again when it's free.`);
  }
  console.log(`Claimed ${resource} (${mode}) for ${minutes} minutes.${others ? ` Also holding it: ${others}.` : ""}`);
}

async function unclaimResource(opts) {
  const [resource] = opts.args;
  if (!resource) throw new Error("Usage: npx memro-cli unclaim <resource>");
  const { api, key } = account(opts);
  const res = await request(api, "/coordination/release", { method: "POST", key, json: { resource, session_id: cliSession(opts) } });
  if (res.status === 404) return console.log(`You don't hold ${resource}.`);
  if (!res.ok) throw new Error(`Couldn't release: ${res.data?.message || res.status}`);
  console.log(`Released ${resource}.`);
}

// Agent tools put their session ID in the shell they run commands in.
const AGENT_SESSIONS = [["claude-code", "CLAUDE_CODE_SESSION_ID"], ["codex", "CODEX_THREAD_ID"], ["codex", "CODEX_SESSION_ID"]];

/** Who a message is from. An agent that ran `memro send` without --from was once
 * signed as "user", and the recipient was told to treat it as the person's own prompt. */
export function senderOf(from, env = process.env) {
  const agent = AGENT_SESSIONS.find(([, name]) => env[name]);
  const hosted = /^memro-hosted:[0-9a-f-]{36}$/i.test(env.MEMRO_SESSION_ID || "") ? env.MEMRO_SESSION_ID : "";
  const own = agent ? `${agent[0]}:${shortSessionId(env[agent[1]], agent[0])}` : hosted;
  const byAgent = Boolean(own || env.AI_AGENT || env.CLAUDECODE || env.GEMINI_CLI || env.OPENCODE);
  if (from) {
    if (byAgent && from.trim().toLowerCase() === "user") throw new Error("An agent can't send as the user. Leave out --from, or pass your own session.");
    return from;
  }
  if (own) return own;
  if (byAgent) throw new Error('An agent is running this: add --from <your session> (your Memro prompt says "you are …").');
  return "user";
}

/** Add a line to this task's working memory (ADR 0056): a decision by default. */
export async function note(opts, { key, log = console.log } = {}) {
  let kind = "decision";
  const words = [];
  for (let i = 0; i < opts.args.length; i++) {
    if (opts.args[i] === "--kind") kind = opts.args[++i];
    else words.push(opts.args[i]);
  }
  const text = words.join(" ").trim();
  if (!text || !["decision", "question", "tried", "goal"].includes(kind)) throw new Error('Usage: npx memro-cli note "<text>" [--kind decision|question|tried]');
  const session = senderOf(opts.from, opts.env);
  key ??= await workingKey(session === "user" ? "" : session, process.cwd());
  if (!key) throw new Error("Couldn't tell which task or branch this is: run it inside a Git checkout on a named branch, or set MEMRO_TASK_ID.");
  const { api, key: apiKey } = account(opts);
  const res = await request(api, "/coordination/working-memory", { method: "POST", key: apiKey,
    json: { key, lines: [{ kind, text }] }, headers: session === "user" ? {} : { "X-Session-Id": session } });
  if (!res.ok) throw new Error(`Couldn't save the note: ${res.data?.error || res.status}`);
  log(`Noted for ${key}: ${kind}: ${text}`);
}

export async function send(opts, { run = execFileSync, has = onPath, log = console.log } = {}) {
  const [to, ...words] = opts.args;
  // An urgent message stops the agent at its next tool call (#366).
  const message = (opts.urgent ? "URGENT: " : "") + words.join(" ").trim();
  if (!to || !words.join(" ").trim()) throw new Error("Usage: npx memro-cli send <agent> <message> [--urgent] [--wait <seconds>]  (names from `npx memro-cli agents`)");
  const { api, key } = account(opts);
  const from = senderOf(opts.from, opts.env);
  const budget = opts.waitSeconds ? pickupBudget(opts.waitSeconds) : null;
  const { signal } = budget || {};
  const unconfirmed = () => {
    log("Pickup unconfirmed. The client may be offline or lack receipt support. Avoid resending automatically.");
    process.exitCode = 2;
  };
  try {
    const sending = request(api, "/coordination/intent", {
      method: "POST", key, signal,
      json: { resource: `inbox/${to}`, intent: message, session_id: from, ttl_seconds: 7200,
        ...(budget && { receipt_requested: true }) },
    });
    const res = budget ? await budget.run(sending) : await sending;
    if (!res || budget?.expired()) throw Error("Send timed out. The message may have been queued. Check before retrying.");
    if (!res.ok) throw new Error(`Couldn't send: ${res.data?.message || res.status}`);
    if (budget && res.data?.received_at != null) {
      // A duplicate response must describe this exact send. Never wake the
      // recipient again or report success from an unrelated receipt.
      const m = res.data;
      if (isPickup(m, m.id, "inbox/" + to) && (m.session_id ?? m.session) === from && m.intent === message) {
        return log("The matching earlier message was already picked up. No new delivery was requested.");
      }
      return unconfirmed();
    }
    // For short waits the receiving coordinator can wake its agent. Avoid
    // spending the entire deadline on optional synchronous host commands.
    let status;
    if (!budget || budget.remaining() > 1500) {
      const lookup = agentStatus(api, key, to, signal).catch(() => null);
      status = budget ? await budget.run(lookup) : await lookup;
    }
    const boundedRun = budget ? (bin, args, options = {}) => {
      const remaining = Math.floor(budget.remaining()) - 100;
      if (remaining <= 0) throw Error("Wake deadline reached");
      return run(bin, args, { ...options, timeout: Math.min(options.timeout || remaining, remaining), killSignal: "SIGKILL" });
    } : run;
    const herdr = promptHerdr(status, to, boundedRun, has);
    const app = herdr.woke || budget?.expired() ? "" : promptApp(status, boundedRun, has);
    const detail = herdrOf(status?.reason) ? ` Herdr: ${herdr.reason}.` : "";
    if (herdr.woke) log(`Sent to ${to}, and woke it in its verified herdr workspace.`);
    else if (app) log(`Sent to ${to}, and woke it in its ${app}.`);
    else log(`Queued: waiting for ${to} to check its inbox (expires in 2 hours).${detail}`);
    if (!budget) return;
    const confirmed = res.data?.receipt_requested === true && res.data.id &&
      await pollPickup(to, res.data.id, budget, async route => {
        const snapshot = await request(api, route, { key, signal, headers: { "X-Session-Id": from } });
        return snapshot.ok ? snapshot.data?.intents : [];
      });
    if (confirmed) return log("The receiving client picked up the message. Work may still be pending.");
    unconfirmed();
  } finally {
    budget?.close();
  }
}

function pickupBudget(seconds) {
  const until = performance.now() + seconds * 1000;
  const controller = new AbortController();
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => { resolve(null); controller.abort(); }, seconds * 1000);
  });
  return {
    signal: controller.signal,
    remaining: () => until - performance.now(),
    expired: () => controller.signal.aborted || performance.now() >= until,
    run: job => Promise.race([job, deadline]),
    close() { clearTimeout(timer); controller.abort(); },
  };
}

export async function waitForPickup(to, id, seconds, read) {
  const budget = pickupBudget(seconds);
  try { return await pollPickup(to, id, budget, read); }
  finally { budget.close(); }
}

function isPickup(m, id, inbox) {
  return typeof id === "string" && id.trim() && m?.id === id && m.resource === inbox &&
    m.receipt_requested === true && typeof m.received_at === "string" &&
    /^\d{4}-\d{2}-\d{2}T/.test(m.received_at) && Number.isFinite(Date.parse(m.received_at));
}

async function pollPickup(to, id, budget, read) {
  const inbox = "inbox/" + to;
  const route = "/coordination/active?resource=" + encodeURIComponent(inbox);
  while (!budget.expired()) {
    const messages = await budget.run(read(route, budget.signal).catch(() => []));
    if (budget.expired()) break;
    if (Array.isArray(messages) && messages.some(m => isPickup(m, id, inbox))) return true;
    await new Promise(done => setTimeout(done, Math.max(0, Math.min(500, budget.remaining()))));
  }
  return false;
}

async function plan(opts) {
  const roots = planRoots(opts.args);
  const usage = "Usage: npx memro-cli plan <directory-or-file> [more paths...]";
  if (!roots.size) throw new Error(usage);
  // Validate every checkout before publishing the first plan.
  const plans = Array.from(roots, ([cwd, args]) => {
    const paths = normalizePlanPaths(args.map((file) => path.relative(cwd, file) || "."), cwd);
    if (!paths.length) throw new Error(usage);
    const ref = spawnSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd, encoding: "utf8" });
    if (ref.error) throw ref.error;
    if (ref.status === 1) throw new Error(`\`memro plan\` needs a named branch in ${cwd}; create or switch to a branch, then retry.`);
    if (ref.status !== 0) throw new Error(ref.stderr.trim() || `Couldn't read the Git branch in ${cwd}.`);
    return { cwd, paths, branch: ref.stdout.trim() };
  });
  for (const entry of plans) await planIn(opts, entry);
}

async function planIn(opts, { cwd, paths, branch }) {
  const checkout = `${cwd.replace(/\\/g, "/")}@${os.hostname()}`;
  const repoID = repoIdentity(cwd);
  const planRepo = planRepoKey(repoID, cwd);
  const identity = planLeaseIdentity(planRepo, branch, checkout);
  const { api, key, other } = account(opts);
  const payload = { resource: identity.resource, repo_id: repoID, session_id: identity.session,
    intent: encodePlan({ paths, branch, checkout }), ttl_seconds: 7200 };
  const local = other ? {} : readLocal(); // it syncs to the connected account, not to another server
  let res;
  if (local.enabled && local.port && local.token) {
    const route = "/coordination/claim";
    const response = await coordinatorFetch(`http://127.0.0.1:${local.port}${route}`, {
      method: "POST", headers: { Authorization: `Bearer ${local.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(1000),
    }, route, payload);
    if (response.ok) res = { ok: true, data: checkReceipt(route, payload, await response.json().catch(() => null)) };
  }
  if (!res) res = await request(api, "/coordination/claim", { method: "POST", key, json: payload, checkout: cwd });
  if (!res.ok || !res.data?.granted) throw new Error(`Couldn't save this plan: ${res.data?.message || res.data?.holder_session || res.status}`);
  console.log(`Plan shared for ${branch}: ${paths.join(", ")}`);
  // The plan lease belongs to the worktree, while edit hooks use the
  // caller's runtime session. Neither is a competing agent.
  let caller = "";
  try {
    const from = senderOf(opts.from, opts.env);
    if (from !== "user") caller = from;
  } catch { /* an unknown caller still sees all other sessions */ }
  const activeRoute = "/coordination/active" + (repoID ? "?repo_id=" + encodeURIComponent(repoID) : "");
  let active = null;
  const coordinator = other ? {} : readLocal();
  if (coordinator.enabled && coordinator.port && coordinator.token) {
    try {
      const response = await fetch(`http://127.0.0.1:${coordinator.port}${activeRoute}`, {
        headers: { Authorization: `Bearer ${coordinator.token}`, "X-Session-Id": identity.session },
        signal: AbortSignal.timeout(1500),
      });
      if (response.ok) active = await response.json();
    } catch { /* fall back to the cloud's last synchronized view */ }
  }
  if (!active) {
    const response = await request(api, activeRoute, { key, checkout: cwd });
    if (response.ok) active = response.data;
  }
  const claims = active?.claims || [];
  const repo = repoOf(cwd);
  const { overlaps, check } = planAdvice({ paths, branch, claims, session: identity.session, caller, repo, repoID: planRepo });
  const order = planFileOrder(overlaps, claims, repo, planRepo);
  for (const row of overlaps) {
    const details = row.overlaps.map((x) => `${x.planned} overlaps ${x.with_path}`).join(", ");
    console.log(`Memro plan overlap with ${row.session}${row.branch ? ` on ${row.branch}` : ""}: ${details}. Coordinate via memro send.`);
  }
  if (order.length) console.log(order.join("\n"));
  else if (overlaps.length) console.log("Work on another part first.");
  if (check) console.log(check);
}

/** List, edit or delete the repo's rules in .memro/rules.md, the ones every
 * agent here is shown at each prompt, and move rules saved in the Memro
 * account before the file existed into it. */
async function rules(opts) {
  const [action, n, ...words] = opts.args;
  const file = rulesFile(process.cwd());
  const shown = path.relative(process.cwd(), file);
  const local = readRules(process.cwd());
  const repo = repoOf();
  let cfg = null;
  // Offline has no key either: asking the account would send this folder's name out.
  try { const { api, key } = account(opts); if (key) cfg = { api, apiKey: key }; } catch { /* no account: the file alone */ }
  const older = cfg ? await rulesFor(cfg, repo).catch(() => []) : [];
  const unmoved = older.filter((r) => !local.includes(r.text));

  if (!action) {
    if (!local.length && !unmoved.length) return console.log(`No rules yet. Tell your agent one ("never…", "always…") and the hook adds it to ${shown}.`);
    if (local.length) console.log(ui.c.dim(`Rules in ${shown}:`));
    // Rules that name a term in backticks are checked on every edit.
    local.forEach((r, i) => console.log(`${String(i + 1).padStart(3)}. ${r}${brokenRules([r], r.match(/`([^`]+)`/)?.[1] || "").length ? ui.c.dim("  (checked on edits)") : ""}`));
    if (unmoved.length) {
      console.log(ui.c.dim(`\nSaved in your Memro account before ${shown} (agents still see them). Move them into the file with \`npx memro-cli rules import\`:`));
      for (const r of unmoved) console.log(`     ${r.text}`);
    }
    return;
  }
  if (action === "import") {
    if (!cfg) {
      account(opts); // throws "Not connected…"
      throw new Error("This machine is offline-only, so there are no account rules to import. Run `npx memro-cli connect` to use an account.");
    }
    if (!older.length) return console.log("Nothing to import: your Memro account holds no rules for this repo.");
    addRules(process.cwd(), older.map((r) => r.text));
    for (const r of older) {
      const del = await request(cfg.api, `/memory/${r.id}`, { method: "DELETE", key: cfg.apiKey });
      if (!del.ok) throw new Error(`Copied the rules into ${shown}, but couldn't remove one from your account: ${del.data?.message || del.status}`);
    }
    return console.log(`Moved ${older.length} rule${older.length === 1 ? "" : "s"} into ${shown}. Commit it to share them.`);
  }
  if (action !== "edit" && action !== "delete") throw new Error(`Unknown rules action "${action}". Use \`rules\`, \`rules edit <n> <text>\`, \`rules delete <n>\` or \`rules import\`.`);
  const rule = local[Number(n) - 1];
  if (!/^\d+$/.test(n || "") || !rule) throw new Error(`No rule ${n ?? ""} in ${shown}. Run \`npx memro-cli rules\` for the numbers.`);
  const text = words.join(" ").replace(/\s+/g, " ").trim();
  if (action === "edit" && !text) throw new Error("Usage: npx memro-cli rules edit <n> <new text>");
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const at = lines.findIndex((l) => l.startsWith("- ") && l.slice(2).trim() === rule);
  if (action === "edit") lines[at] = `- ${text}`;
  else lines.splice(at, 1);
  fs.writeFileSync(file, lines.join("\n"));
  console.log(action === "edit" ? `Rule ${n} is now: ${text}` : `Deleted: ${rule}`);
}

/** Land this worktree's branch on the branch the main checkout has out, one
 * agent at a time: worktrees keep agents apart while they work, but every
 * branch meets at merge time (the launch benchmark: 4 of 5 branches
 * conflicted). Holding `land/<repo>` means each agent rebases onto what landed
 * before it and sees those commits when it has to resolve a conflict. */
async function land(opts) {
  const { api, key, other } = account(opts);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const top = git("rev-parse", "--show-toplevel");
  const mainDir = git("worktree", "list", "--porcelain").match(/^worktree (.+)$/m)[1];
  if (path.resolve(mainDir) === path.resolve(top)) throw new Error("Run `land` from a worktree, not the main checkout.");
  if (fs.existsSync(git("rev-parse", "--git-path", "rebase-merge"))) {
    throw new Error("A rebase is still in progress: resolve the conflicts, `git add` the files, run `git -c core.editor=true rebase --continue`, then run `land` again.");
  }
  if (git("status", "--porcelain")) throw new Error("This worktree has uncommitted or untracked files. Commit your changes first (git add <files> && git commit -m \"...\"), then run `land` again.");
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  const target = git("-C", mainDir, "rev-parse", "--abbrev-ref", "HEAD");
  let configuredBase = "";
  try { configuredBase = git("config", "--get", `branch.${branch}.memro.base`); } catch { /* ordinary unstacked branch */ }
  const stackedBase = configuredBase || opts.base;
  if (!configuredBase && opts.base) git("config", `branch.${branch}.memro.base`, opts.base);
  if (stackedBase && stackedBase !== target) {
    let isLanded = false;
    try { git("merge-base", "--is-ancestor", stackedBase, target); isLanded = true; } catch { /* stacked parent is not on the landing target yet */ }
    if (!isLanded) {
      process.exitCode = 2;
      return console.log(`This branch is stacked on ${stackedBase}, which has not landed on ${target} yet. Land ${stackedBase} first, then rerun memro land.`);
    }
  }
  const resource = `land/${repoOf(mainDir)}`; // every worktree names it alike, origin or not
  const session = opts.from || `land:${branch}`;

  // Below the 2-minute limit agents' shell tools put on one command.
  const until = Date.now() + Number(process.env.MEMRO_LAND_WAIT_SECONDS ?? 100) * 1000;
  let r;
  for (;;) {
    const res = await request(api, "/coordination/claim", {
      method: "POST", key, json: { resource, session_id: session, intent: `landing ${branch} on ${target}`, ttl_seconds: 600 },
    });
    if (!res.ok) throw new Error(`Memro API returned ${res.status}`);
    r = res.data;
    if (r.granted || Date.now() > until) break;
    await new Promise((done) => setTimeout(done, 3000));
  }
  if (!r.granted) {
    process.exitCode = 2;
    return console.log(`${r.holder_session || "Another agent"} is still landing (${untagged(r.intent || "")}). Run \`land\` again in a minute; your branch is untouched.`);
  }
  if (r.handoff_summary) console.log(`Landed before you: ${r.handoff_summary}`);

  // Rebase, test, then fast-forward only if main is still what was tested. If
  // main moved during the tests (a direct commit), try again on the new main
  // (ADR 0047 §6), a few times, before giving up.
  const attempts = Number(process.env.MEMRO_LAND_ATTEMPTS ?? 3);
  let changedFiles = [];
  for (let attempt = 1; ; attempt++) {
    const base = git("merge-base", branch, target);
    try {
      git("rebase", target);
    } catch (err) {
      const files = git("diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
      process.exitCode = 1;
      if (!files.length) {
        // Not a conflict: git itself failed (a sandbox blocking writes, no git identity…). Say what it said.
        try { git("rebase", "--abort"); } catch { /* nothing to abort */ }
        const lines = String(err.stderr || err.message || "").split(/\r\n|\r|\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("hint:"));
        const said = (lines.filter((l) => /^(error|fatal):/.test(l)).slice(0, 2).join(" ") || lines.slice(-2).join(" ")) || "git failed";
        console.log(`Couldn't rebase ${branch} onto ${target}: ${said}`);
        if (/operation not permitted|read-only file system|permission denied|insufficient permission/i.test(said)) {
          const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
          // Codex's workspace-write sandbox keeps every .git read-only, even with --add-dir (checked 2026-12-22).
          console.log(`Your agent's sandbox can't write the repo's git folder (${common}), so it can't commit or land. ` +
            "Approve the agent's request for more access when it asks, or run `memro land` yourself from a terminal outside the sandbox.");
        }
        await request(api, "/coordination/release", { method: "POST", key, json: { lease_id: r.lease_id, resource, session_id: session } }).catch(() => {});
        return;
      }
      // The lease stays ours (10 minutes, renewed when this runs again), so nobody lands under us while we resolve.
      console.log(`Conflicts rebasing ${branch} onto ${target} in: ${files.join(", ")}`);
      console.log(`What landed on ${target} since you branched, in those files:`);
      console.log(git("log", "--format=  %h %s", `${base}..${target}`, "--", ...files) || "  (nothing listed)");
      return console.log("Keep both their change and yours in each file, `git add` it, run `git -c core.editor=true rebase --continue`, " +
        "run the tests, then run `land` again.");
    }
    // Read the gate from main again on each retry. Run it on the rebased tree.
    const failure = runLandChecks(mainDir, top);
    if (failure) {
      process.exitCode = 1;
      await request(api, "/coordination/release", { method: "POST", key, json: { lease_id: r.lease_id, resource, session_id: session } }).catch(() => {});
      console.log(`Check ${failure.command} failed on ${branch} combined with ${target} (${failure.reason}).`);
      if (failure.output) console.log(failure.output);
      console.log(landCheckContext({ top, target, base, output: failure.output, handoff: r.handoff_summary }));
      return console.log("Nothing landed. Fix the rebased branch, commit and run `land` again.");
    }
    const landTest = landTestCommand(mainDir, opts.test);
    const testCmd = landTest?.command;
    if (testCmd) {
      console.log(`Testing ${branch} on top of ${target}: ${testCmd}`);
      console.log(`memro land: testing with ${testCmd} (from ${landTest.source})`);
      const run = spawnSync(testCmd, { shell: true, stdio: "inherit", timeout: Number(process.env.MEMRO_LAND_TEST_SECONDS ?? 600) * 1000 });
      if (run.status !== 0) {
        process.exitCode = 1;
        await request(api, "/coordination/release", { method: "POST", key, json: { lease_id: r.lease_id, resource, session_id: session } }).catch(() => {});
        return console.log(`The tests failed on ${branch} combined with ${target}${run.error ? ` (${run.error.code || run.error.message})` : ""}. ` +
          `Nothing landed. Your branch is rebased: fix it, commit, and run \`land\` again.`);
      }
    } else if (attempt === 1) {
      console.log("No tests ran: no supported test setup was detected; pass --test \"<cmd>\" or put the command in .memro/land-test to land only when they pass.");
    }
    changedFiles = rangesBetween(mainDir, target, branch);
    try {
      git("-C", mainDir, "merge", "--ff-only", branch);
      break;
    } catch {
      // main moved during the tests: what was tested isn't what would land.
      if (attempt < attempts) {
        console.log(`${target} changed while the tests ran; trying again on the new ${target} (attempt ${attempt + 1} of ${attempts}).`);
        continue;
      }
      process.exitCode = 1;
      await request(api, "/coordination/release", { method: "POST", key, json: { lease_id: r.lease_id, resource, session_id: session } }).catch(() => {});
      return console.log(`${target} kept changing while the tests ran (${attempts} tries). Nothing landed; run \`land\` again when it's quieter.`);
    }
  }
  if (changedFiles.length) {
    try {
      let active = null;
      const coordinator = other ? {} : readLocal();
      if (coordinator.enabled && coordinator.port && coordinator.token) {
        try {
          const response = await fetch(`http://127.0.0.1:${coordinator.port}/coordination/active`, {
            headers: { Authorization: `Bearer ${coordinator.token}` }, signal: AbortSignal.timeout(1000),
          });
          if (response.ok) active = { data: await response.json() };
        } catch { /* use the last server sync */ }
      }
      if (!active) active = await request(api, "/coordination/active", { key });
      const ownRepo = repoIdentity(mainDir);
      for (const peer of active.data?.claims || []) {
        if (!String(peer.resource || "").startsWith("agents/") || peer.session_id === session
            || (peer.repo_id && ownRepo && peer.repo_id !== ownRepo)) continue;
        const peerStatus = peer.status && typeof peer.status === "object" ? peer.status : {};
        const overlap = rangeOverlaps(changedFiles, peerStatus.changed_files || []);
        if (!overlap.length) continue;
        const files = overlap.map((file) => `${file.path}:${file.lines.join(",")}`).join(", ");
        await request(api, "/coordination/intent", { method: "POST", key, json: {
          resource: `inbox/${peer.session_id}`,
          intent: `Memro: ${branch} landed on ${target} with changes in ${files}. Rebase your branch onto ${target} and rerun your tests before continuing.`,
          session_id: session, ttl_seconds: 7200,
        } });
      }
    } catch { /* landing completed; peer notices can retry on their next conflict scan */ }
  }
  const summary = `${session} landed ${branch}: ${git("log", "-1", "--format=%s")}`;
  const handoff = await request(api, "/coordination/handoff", { method: "POST", key,
    json: { resource, session_id: session, lease_id: r.lease_id, handoff_ack: r.handoff_id, summary } });
  console.log(`Landed ${branch} on ${target}.`);
  if (!handoff.ok) throw new Error(`Could not confirm the landing note (HTTP ${handoff.status}). Check the board before cleanup.`);
  if (opts.done) {
    const active = await request(api, "/coordination/active", { key });
    if (!active.ok) throw new Error(`Couldn't check the live agent board before cleanup (${active.status}); keeping the worktree.`);
    await landDone({ top, mainDir, branch, session, cwd: process.cwd(), activeClaims: active.data?.claims || [] });
  }
}

/** An idle agent runs no hooks, so it would only see the message at its next
 * prompt. If it sits in a herdr pane, prompt it there; its prompt hook then
 * shows it the message. A pane on another machine is reached through herdr's
 * saved SSH machines (`herdr machine add`), found by the agent's own session
 * id, since pane ids repeat from machine to machine. */
export async function wakeInHerdr(api, key, to, run = execFileSync, has = onPath) {
  return (await wakeInHerdrResult(api, key, to, run, has)).woke;
}

export async function wakeInHerdrResult(api, key, to, run = execFileSync, has = onPath) {
  return promptHerdr(await agentStatus(api, key, to), to, run, has);
}

async function agentStatus(api, key, to, signal) {
  const res = await request(api, `/coordination/active?resource=${encodeURIComponent(`agents/${to}`)}`, { key, signal });
  return res.data?.claims?.find((c) => c.resource === `agents/${to}`);
}

// The pane only gets a fixed notification. Pickup and its opt-in stay
// with the receiving agent, which must check the current assignment.
export async function wakeAssigned(task, { lookup, run = execFileSync, has = onPath }) {
  const to = task.assignee;
  const status = await lookup(to);
  const meta = status?.status;
  if (status?.session_id !== to || status.released_at ||
      (status.expires_at && !(Date.parse(status.expires_at) > Date.now())) ||
      meta?.workspace?.verified !== true || !idleSession(meta.state) ||
      (task.machine && task.machine.toLowerCase() !== meta.machine?.toLowerCase())) return false;
  return promptHerdr(status, to, run, has,
    "Memro has an assigned task for you. Check your current assignments. Keep your existing task and automatic pickup settings.").woke;
}

function promptHerdr(status, to, run, has, prompt = WAKE) {
  const reason = status?.reason || "";
  const tag = herdrOf(reason).match(/^herdr (\S+) (\S+)@(.+)$/);
  const meta = status?.status;
  const workspace = meta?.workspace;
  // Older hooks only published a checkout and sometimes an inherited pane.
  // Require a full sortable-ID hash and a typed live match for these leases.
  const legacy = !meta?.v && !workspace && !appOf(reason) && /^[\w-]+:[a-f0-9]{12}$/.test(to);
  const host = tag?.[3] || (legacy && whereOf(reason).match(/@([^@]+)$/)?.[1]);
  if (!host) return { woke: false, reason: "this agent has no Herdr workspace" };
  if (status?.released_at || !/^(idle|done)\b/.test(reason) || (meta?.state && !idleSession(meta.state))) return { woke: false, reason: "the agent is not idle" };
  if ((meta?.machine && meta.machine !== host) || (status.session_id && status.session_id !== to)
      || (!legacy && (workspace?.kind !== "herdr" || workspace.verified !== true || !workspace.id || workspace.id !== tag[2]))) {
    return { woke: false, reason: "the recorded Herdr workspace is missing, unverified, or does not match the legacy pane tag" };
  }
  if (!has("herdr")) return { woke: false, reason: "the Herdr CLI is not installed here" };
  if ((to.split(":")[1] || "").length < 8) return { woke: false, reason: "the target has no verifiable agent session ID" };
  const lookup = (where) => {
    const agents = listHerdr(run, where, 15000);
    const agent = herdrAgent(agents, to) || (workspace && sameHerdrProcess(agents, to, workspace, run, where));
    if (!agent || ((prompt !== WAKE || agent.agent_status) && !idleTurn(agent.agent_status))) return null;
    if (legacy && !agent.agent) return null;
    if (tag && agent.pane_id !== tag[2]) return null;
    return agent.pane_id;
  };
  const refused = { woke: false, reason: "Herdr could not verify a unique agent_session and matching workspace ID" };
  try {
    let where = ["--session", tag?.[1] || "default"];
    if (host !== os.hostname()) {
      const machines = JSON.parse(run("herdr", ["machine", "list", "--json"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 5000,
      }));
      const routes = [];
      for (const machine of machines) {
        if (machine.enabled === false || !(machine.id || machine.label)) continue;
        const route = ["--machine", machine.id || machine.label];
        try {
          if (lookup(route)) routes.push(route);
        } catch { /* unavailable profile */ }
      }
      if (routes.length !== 1) return refused;
      where = routes[0];
    }
    // Recheck the selected remote after scanning. Never retry an uncertain
    // submission on another machine, even if the SSH response was lost.
    const pane = lookup(where);
    if (!pane) return refused;
    run("herdr", [...where, "agent", "prompt", pane, prompt], { stdio: "ignore", windowsHide: true, timeout: 15000 });
    return { woke: true, reason: "" };
  } catch {
    return { woke: false, reason: "Herdr could not confirm the session and workspace; the message stays in the inbox" };
  }
}

/** The same for an idle agent in a T3 Code thread or an Orca terminal:
 * the app's own CLI hands it the wake as its next prompt. Returns where, or "". */
const APPS = {
  // The thread id comes from a claim: an id, never an option or anything else.
  t3: { where: "T3 Code thread", bin: (has) => (has("t3") ? "t3" : t3Installed()),
    args: (id) => { if (!/^\w[\w.:-]{0,127}$/.test(id)) throw Error("Invalid T3 thread id"); return ["thread", "send", id, WAKE]; } },
  orca: { where: "Orca terminal", bin: orcaCli, args: (id) => ["terminal", "send", "--terminal", id, "--text", WAKE, "--enter"] },
};
export async function wakeInApp(api, key, to, run = execFileSync, has = onPath) {
  return promptApp(await agentStatus(api, key, to), run, has);
}

/** An idle Antigravity agent on this machine: the Memro wake extension
 * (integrations/antigravity-wake) watches ~/.memro/wake/antigravity and sends
 * the agent a fixed wake line; the hook then delivers the message. Only when
 * the extension has said it runs here (.ready). Returns where, or "". */
export function wakeAntigravity(status, { home = memroHome(), now = Date.now() } = {}) {
  const s = status?.status;
  if (s?.tool !== "antigravity" || s.machine !== os.hostname() || !status.reason?.startsWith("idle")) return "";
  const dir = path.join(home, ".memro", "wake", "antigravity");
  if (!fs.existsSync(path.join(dir, ".ready"))) return "";
  const checkout = String(s.checkout || "");
  const folder = checkout.includes("@") ? checkout.slice(0, checkout.lastIndexOf("@")) : s.repo;
  if (!folder || !path.isAbsolute(folder)) return "";
  try {
    fs.writeFileSync(path.join(dir, `${now}-${randomUUID()}.json`), JSON.stringify({ folder, at: now }), { mode: 0o600 });
    return "Antigravity agent panel";
  } catch {
    return ""; // the message still waits in its inbox for the next prompt
  }
}

function promptApp(status, run, has) {
  const antigravity = wakeAntigravity(status);
  if (antigravity) return antigravity;
  const workspace = status?.status?.workspace;
  if (!workspace || workspace.verified !== true || !["t3", "orca"].includes(workspace.kind) || !workspace.id || !status.reason?.startsWith("idle")) return "";
  if (status.status.machine !== os.hostname() && !(workspace.kind === "orca" && workspace.environment)) return "";
  const app = APPS[workspace.kind];
  const bin = app.bin(has);
  if (!bin) return "";
  try {
    const args = app.args(workspace.id);
    const options = { stdio: "ignore", timeout: 30_000 };
    if (app === APPS.orca) runOrca(run, bin, workspace, args, options);
    else run(bin, args, options);
    return app.where;
  } catch {
    return ""; // the app isn't running or the thread/terminal is gone: the message still waits in its inbox
  }
}
const sameDir = (a = "", b = "") => {
  const norm = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
};
const WAKE = "You have a new Memro message available in your inbox. Keep working on your current task; only change direction if the user explicitly asks you to.";

async function doctor(opts) {
  const root = resolveProjectRoot(process.cwd());
  const inProject = !isHomeOrRoot(root);
  const cwd = inProject ? root : process.cwd();
  ui.intro("Memro doctor", inProject ? tilde(cwd) : "global setup");
  ui.gap();

  const creds = loadCredentials();
  const other = otherServer(opts, creds);
  const boardKey = opts.key || process.env.MEMRO_API_KEY || (other ? "" : creds?.api_key);
  const localOnly = offline(creds) && !other && !opts.key;
  const boardAPI = other ? opts.api : creds?.api_url || opts.api;
  if (localOnly) {
    ui.line(`Mode       ${ui.c.dim("offline only: no account, nothing leaves this machine")}`);
    const target = await offlineCoordinator().catch(err => {
      if (!(err instanceof CoordinatorError)) throw err;
      ui.report(ui.c.yellow("! ") + err.message);
      return null;
    });
    if (target) ui.ok("Local coordinator", target.url);
    if (target && target.memoryMaxChars == null) {
      ui.warn("An older coordinator is still running. If it doesn't update automatically, restart it. " + restartOffline);
    }
  } else if (boardKey) {
    const who = await request(boardAPI, "/auth/whoami", { key: boardKey }).catch((err) => ({ error: err.message }));
    const state = who.error || (who.ok ? "key valid" : `key not valid (${who.status}): run npx memro-cli connect`);
    ui.line(`Signed in  ${ui.c.dim(`agent ${(who.data?.agent_id || (!other && creds?.agent_id) || "unknown").slice(0, 12)}… · ${host(boardAPI)} ·`)} ${state}`);
    if (who.ok) {
      const info = keyScope(who.data);
      ui.line("Key scope  " + info.label);
      if (info.hint) ui.warn(info.hint);
    }
    if (creds?.api_key === boardKey) ui.line(`Key kept  ${ui.c.dim(keyStorage(CREDENTIALS()) === KEYCHAIN ? "in the system keychain" : "in ~/.memro/credentials.json (no system keychain here)")}`);
  } else {
    ui.line(ui.c.dim("No saved key in ~/.memro/credentials.json"));
  }
  ui.gap();

  const board = other && !boardKey ? { skipped: true, message: noKeyFor(opts.api).message } : localOnly ? { skipped: true, message: "not used offline" } : await probeBoard({ api: boardAPI, key: boardKey,
    local: !other && boardKey === creds?.api_key ? readLocal() : {} });
  const boardFailed = !board.skipped && !board.ok;
  if (board.skipped) ui.warn("Account board  " + board.message);
  else (board.ok ? ui.ok : ui.fail)("Account board", board.message);
  if (boardFailed) process.exitCode = 1;
  ui.gap();

  const health = hookHealth(hookLogLines());
  if (health.rows.length || health.overBudget || health.failed) {
    ui.line("Hooks on this machine, last 24 h");
    for (const r of health.rows) ui.line(ui.c.dim(`  ${r.event.padEnd(18)} ${String(r.count).padStart(5)} runs · p50 ${r.p50} ms · p95 ${r.p95} ms`));
    const trouble = [health.overBudget && `${health.overBudget} over budget`, health.failed && `${health.failed} failed`].filter(Boolean).join(" · ");
    if (trouble) ui.warn(`  ${trouble} (see ~/.memro/hooks/log.jsonl)`);
    ui.gap();
  }

  const clients = opts.clients ? selectClients(opts.clients) : CLIENTS;
  const rows = await diagnose(clients, { cwd, inProject,
    ...(offline(creds) ? { check: async () => ({ ok: false, error: "remote MCP configured while offline" }) } : {}) });
  if (!rows.length) {
    ui.warn("No tools have Memro, and none of the supported tools were found.");
    return ui.outro("Run `npx memro-cli connect` to set one up.");
  }
  const width = Math.max(...rows.map((r) => r.client.name.length)) + 2;
  for (const r of rows) {
    const name = r.client.name.padEnd(width);
    if (r.problem === "not connected" && localOnly && r.hooksRegistered) {
      // Offline setup can install hooks without a memory server (--no-memory).
      ui.line(`   ${name} coordination only · to add memory, run npx memro-cli connect --offline --client ${r.client.id}`);
    } else if (r.problem === "not connected") {
      ui.fail(name, `MCP not configured · npx memro-cli connect${localOnly ? " --offline" : ""} --client ${r.client.id}`);
    } else {
      const where = `${r.scope === "user" ? "global" : r.scope} ${r.scope === "local" ? tilde(r.file) : formatPath(r.file, r.scope === "user" ? "user" : "project", cwd)}`;
      const detail = [where, r.offline ? "local stdio" : `key ${r.keySource}`, r.tools != null && `${r.tools} tools`, r.problem].filter(Boolean).join(" · ");
      (r.problem ? ui.fail : ui.ok)(name, detail);
      for (const f of r.overridden) ui.line(ui.c.dim(`${"".padEnd(width + 3)}overrides ${tilde(f)}`));
    }
    if (r.hookProblem) ui.fail("".padEnd(width), r.hookProblem);
    if (r.hookNote) ui.line(ui.c.dim(`${"".padEnd(width + 3)}${r.hookNote}`));
    if (r.instructions === false) ui.line(ui.c.dim(`${"".padEnd(width + 3)}no Memro note in its instructions: it uses Memro only when asked`));
  }
  ui.gap();
  const broken = rows.filter((r) => r.hookProblem || (r.problem && r.problem !== "not connected")).length;
  process.exitCode = broken || boardFailed ? 1 : 0;
  ui.outro(
    broken ? `${broken} ${broken === 1 ? "tool needs" : "tools need"} attention.`
      : boardFailed ? "Account board needs attention." : "No errors found in configured integrations.",
    "This reads each tool's config and asks the Memro server directly; restart a tool after changing its config or installing Node.",
  );
}

function hookLogLines() {
  const file = path.join(memroHome(), ".memro", "hooks", "log.jsonl");
  const lines = [];
  for (const f of [`${file}.1`, file]) {
    try { lines.push(...fs.readFileSync(f, "utf8").split("\n")); } catch { /* no log yet */ }
  }
  return lines;
}

/** memro timeline <session>: what one agent was told, claimed, warned about and did (#283). */
async function timeline(opts) {
  const session = opts.args[0];
  if (!session) throw new Error("Usage: npx memro-cli timeline <session>  (a session from `npx memro-cli agents`)");
  const { api, key, localMemory } = account(opts);
  const { ok, status, data } = localMemory && !key
    ? { ok: true, data: { timeline: localTimeline(hookLogLines(), session) } }
    : await request(api, `/coordination/timeline?session=${encodeURIComponent(session)}&limit=100`, { key });
  if (!ok) throw new Error(data?.error || data?.message || `The server answered ${status}`);
  const entries = data?.timeline || [];
  if (!entries.length) console.log(`No timeline entries for ${session}.`);
  for (const e of entries) {
    const when = new Date(e.at).toLocaleString();
    console.log(`${when}  ${e.kind}${e.outcome ? ` · ${e.outcome}` : ""}${e.resource ? ` · ${e.resource}` : ""}${e.detail ? `  ${e.detail}` : ""}`);
  }
  for (const m of data?.machines || []) {
    console.log(ui.c.dim(`machine ${m.machine_id}: last sync ${Math.round(m.age_seconds)} s ago${m.fresh ? "" : " (stale)"}`));
  }
}

/** memro remember "<fact>": keep a fact for this project, in the account, or on
 * this machine when it is offline (#364). */
async function remember(opts) {
  const content = opts.args.join(" ").trim();
  if (!content) throw new Error('Usage: npx memro-cli remember "<a fact worth keeping>"');
  const { api, key, localMemory } = account(opts);
  const project = localMemory ? projectOf() : repoIdentity(process.cwd());
  let by;
  try { by = senderOf(opts.from, opts.env); } catch { /* no session was supplied */ }
  const origin = by && by !== "user" ? { saved_by: by, session_id: conversationID(by), metadata: { agent_session: by } } : {};
  if (localMemory && !key) {
    origin.saved_by ??= "user";
    origin.saved_via = "cli";
  }
  const res = await request(api, "/memory", { method: "POST", key, json: { content, ...origin, memory_type: "semantic", ...(project && { project_id: project }) } });
  if (!res.ok) throw new Error(`Couldn't remember it: ${res.data?.message || res.data?.error || res.status}`);
  if (typeof res.data?.id !== "string" || !res.data.id.trim()) {
    throw new Error("Could not confirm the save. Check memro recall before retrying.");
  }
  console.log(offline() ? "Remembered on this machine." : "Remembered.");
  if (localMemory && !key && res.data.possible_contradiction) {
    ui.warn("Possible contradiction with " + res.data.possible_contradiction + ". Both notes were kept. Compare them with memro recall.");
  }
  const { stored, limit } = res.data || {};
  if (offline() && stored >= limit * 0.9) {
    ui.warn(`This machine holds ${stored} memories offline; past ${limit}, saving each one gets slower. Nothing is deleted. ` +
      "`npx memro-cli connect` moves them to an account.");
  }
}

// Use only the search result's public fields. Writer labels are supplied by
// clients and must never be interpreted as proof that a person verified a fact.
function recallSource(m, local) {
  const fields = [];
  const label = value => JSON.stringify(terminalLabel(value).slice(0, 160));
  if (local) fields.push("local");
  else if (m.scope === "team" || m.scope === "personal") fields.push(m.scope);
  if (!local && m.scope === "team" && terminalLabel(m.author)) fields.push("author " + label(m.author));
  if (terminalLabel(m.saved_by)) fields.push("writer " + label(m.saved_by));
  if (terminalLabel(m.session_id)) fields.push("session " + label(m.session_id));
  if (local && (m.saved_via === "cli" || m.saved_via === "mcp")) fields.push("via " + m.saved_via.toUpperCase());
  if (!local) {
    if (m.evidence === "person") fields.push("person supplied");
    else if (m.evidence === "tests_passed") fields.push("tests passed");
    else if (m.evidence === "unverified") fields.push("unverified");
  }
  if (local) fields.push("unverified");
  // Recording time and effective time are distinct. Omit unknown bounds.
  for (const [key, prefix] of [["valid_from", "effective from "], ["valid_until", "until "]]) {
    const stamp = m[key];
    if (typeof stamp === "string" && /^\d{4}-\d\d-\d\d(?:T[0-9:.+Z-]+)?$/.test(stamp) && Number.isFinite(Date.parse(stamp))) {
      fields.push(prefix + stamp + (key === "valid_until" ? " (exclusive)" : ""));
    }
  }
  if (["planned", "cancelled"].includes(m.fact_status)) fields.push(m.fact_status);
  if (m.is_superseded === true) fields.push("superseded");
  return fields.join(" · ") || "source unavailable";
}

/** memro recall <query>: what Memro remembers about it, this project's and global. */
async function recall(opts) {
  const query = opts.args.join(" ").trim();
  if (!query) throw new Error("Usage: npx memro-cli recall <what you want to know>");
  const { api, key, localMemory } = account(opts);
  // The local coordinator interprets an empty project as every project.
  // Match local MCP: outside a project, only global memories are visible.
  const local = localMemory && !key;
  const project = localMemory ? projectOf() : repoIdentity(process.cwd());
  const scope = project || (localMemory ? randomUUID() : "");
  const res = await request(api, `/search?${new URLSearchParams({ query, limit: "10", ...(scope && { project_id: scope }), ...(opts.why && { explain: "true" }) })}`, { key });
  if (!res.ok) throw new Error(`Couldn't search: ${res.data?.message || res.data?.error || res.status}`);
  if (opts.why && local && res.data?.fallback) {
    console.log("Semantic recall fell back to keywords (" + terminalLabel(res.data.fallback) + ").");
  }
  const rows = res.data?.results || [];
  let results = localMemory && !project ? rows.filter(m => !m.project_id) : rows;
  if (opts.tokenBudget) {
    const { fitRecallBudget } = await import("./recall-budget.js");
    const packed = fitRecallBudget(results, opts.tokenBudget);
    if (opts.why) console.log("Recall budget " + opts.tokenBudget + " · " + (results.length - packed.results.length) + " omitted from the shortlist.");
    if (packed.budget_exceeded && !packed.results.length) return console.log("No complete memory fits. Increase --token-budget.");
    results = packed.results;
  }
  if (!results.length) return console.log("Nothing remembered about that yet.");
  const display = local ? (await import("./local-search.js")).searchableContent : text => text;
  const annotated = local ? (await import("./memory-staleness.js")).markStale({results}, project).results : results;
  for (const m of annotated) {
    const date = String(m.event_date || m.created_at || "").slice(0, 10) || "undated";
    const id = m.id ?? m.memory_id;
    console.log(`${opts.ids && id ? id + "  " : ""}${date}  ${display(m.content)}`);
    if (local && m.contradiction) {
      const { relative, content, id: source } = m.contradiction;
      if (opts.why && source) console.log(ui.c.dim("  ↳ Conflicting memory " + terminalLabel(source)));
      console.log(ui.c.yellow("  ↳ Possible contradiction (" + relative + " save): ") + display(content));
    }
    if (opts.sources) console.log(ui.c.dim("  ↳ " + recallSource(m, local)));
    if (opts.why) {
      const match = m.matched?.length ? "matched " + m.matched.join(", ") : "";
      const similarity = Number.isFinite(m.similarity) ? "similarity " + m.similarity.toFixed(2) : "";
      const score = Number.isFinite(m.score) ? "score " + m.score.toFixed(3) : "";
      const scope = m.project_id ? "project" : local ? "global" : m.project_scope || "scope unavailable";
      const reason = [scope, res.data.search_mode || res.data.mode, match, similarity, score].filter(Boolean);
      console.log(ui.c.dim("  ↳ " + reason.map(terminalLabel).join(" · ")));
    }
    if (local && m.staleness?.label === "may be stale") {
      const { reference, commits, changed_lines } = m.staleness;
      console.log("  ↳ may be stale · " + terminalLabel(reference) + " · " + commits + " commits · " + changed_lines + " changed lines");
      const writer = opts.sources ? "" : recallSource(m, true) + " · ";
      console.log(ui.c.dim("  ↳ " + writer + terminalLabel(m.created_at) + " · project " + terminalLabel(m.project_id)));
    }
  }
}

/** memro summary [--since 12h]: what every agent did in a period (#294). */
async function summary(opts) {
  const since = opts.since || "24h";
  const { api, key } = account(opts);
  const { ok, status, data } = await request(api, `/coordination/summary?since=${encodeURIComponent(since)}`, { key });
  if (status === 404) throw new Error("This Memro server doesn't have summaries yet. Update it, then try again.");
  if (!ok) throw new Error(data?.error || data?.message || `The server answered ${status}`);
  for (const line of summaryLines(data, since)) console.log(/^\S/.test(line) ? ui.c.bold(line) : line);
}

/** The tools Memro is set up in for this whole machine, not one project. */
export function machineWideTools(cwd = process.cwd(), clients = CLIENTS) {
  return clients.filter((c) => c.supportsScope("user") && readServer(c.file("user", cwd)));
}

async function disconnect(opts) {
  const scope = opts.scope || "user";
  const cwd = scope === "project" ? resolveProjectRoot(process.cwd()) : process.cwd();
  // One command removed Memro from every tool on the machine, and the running
  // agents went dark without a word (#455): say what goes and ask first.
  if (scope === "user" && !opts.clients && !opts.yes && interactive()) {
    const tools = machineWideTools(cwd);
    if (tools.length) {
      ui.warn(`This removes Memro from ${tools.map((c) => c.name).join(", ")} on this whole machine, and ${savedOffline() ? "turns off offline mode (memories stay on disk)" : "forgets its key"}.`);
      ui.line("Agents running now stop reporting and lose Memro's memory tools. To set up only one project, use connect --project.");
      const choice = await pickOne([{ label: "Remove Memro from this machine", value: true }, { label: "Cancel", value: false }],
        { title: "Disconnect this machine?", defaultIndex: 1 });
      if (!choice?.value) return ui.cancelled("Nothing changed.");
    }
  }
  const targets = opts.clients ? selectClients(opts.clients, scope, cwd) : CLIENTS.filter((c) => c.supportsScope(scope));
  for (const c of targets) {
    try {
      if (c.remove({ scope, cwd })) console.log(`  ✔ Removed from ${c.name} (${scope})`);
      if (HOOK_TARGETS[c.id] && removeHooks({ scope, cwd, tool: c.id })) console.log(`  ✔ Removed the ${c.name} edit hooks (${scope})`);
      if (c.id === "claude-code" && removeMemoryTools({ scope, cwd })) console.log(`  ✔ Removed Memro's pre-approved tools from ${c.name} (${scope})`);
      try {
        if (BOARD_COMMAND_TARGETS[c.id] && removeBoardCommand({ scope, cwd, tool: c.id })) {
          console.log(`  ✔ Removed the Memro board shortcut from ${c.name} (${scope})`);
        }
      } catch (err) {
        ui.warn(`Could not remove the board shortcut for ${c.name}. ${err.message}`);
      }
      if (c.rules) {
        const rulesFile = c.rules(scope, cwd);
        if (rulesFile && uninstallInstructions(rulesFile, { frontmatter: c.rulesFrontmatter })) {
          console.log(`  ✔ Removed the Memro note from ${formatPath(rulesFile, scope, cwd)}`);
        }
      }
    } catch (err) {
      console.log(`  ! ${c.name}: ${err.message}`);
    }
  }
  if (scope === "user" && !opts.clients && fs.existsSync(CREDENTIALS())) {
    const wasOffline = savedOffline();
    removeCredentials(CREDENTIALS());
    // Offline mode has no key and no dashboard; its memories stay on disk.
    console.log(wasOffline
      ? `  ✔ Turned off offline mode. Memories saved on this machine stay in ${tilde(path.dirname(memoryFile()))}.`
      : "  ✔ Forgot the local key. Revoke it in the dashboard → API keys.");
  }
}

const tilde = (p) => (p.startsWith(memroHome()) ? "~" + p.slice(memroHome().length) : p);

function formatPath(filePath, scope, cwd) {
  if (scope === "project") {
    const rel = path.relative(cwd, filePath);
    return rel.startsWith("..") || path.isAbsolute(rel) ? tilde(filePath) : `./${rel}`;
  }
  return tilde(filePath);
}

/** `memro local on|off|status`: the local coordinator (memro ADR 0038). */
async function local(opts) {
  const [action = "status"] = opts.args;
  if (opts.args.includes("--fast") && (action !== "on" || opts.args.length !== 2)) throw Error("Usage: memro local on --fast");
  if (action === "up" || action === "down" || (action === "status" && fs.existsSync(path.join(memroHome(), ".memro", "stack", "settings.json")))) {
    if (opts.args.length > 1 || opts.key || opts.apiExplicit) throw Error("Usage: memro local up|down|status");
    const { localStack } = await import("./local-stack.js");
    let targets = [];
    if (action === "up" && (opts.clients || opts.yes || interactive())) {
      if (opts.scope === "project") throw Error("Local server setup uses user scope. Omit --project.");
      targets = await chooseTargets(opts);
      if (!targets) return ui.cancelled();
    }
    if (action !== "up" && opts.embeddings) throw Error("Use --embeddings with local up.");
    const message = await localStack(action, { choice: opts.embeddings,
      choose: interactive() && !opts.yes ? async (items, options) => (await pickOne(items, options))?.value : null,
      notify: message => ui.warn(message) });
    ui.report(message);
    if (targets.length) {
      const installed = installLocalTools(opts, { targets, scope: "user", cwd: process.cwd(), preserveRemote: true });
      if (installed) ui.line("Restart configured tools to load local Memro.");
    }
    if (action === "up" && interactive()) await agents(opts);
    if (action !== "status") return;
  }
  if (action === "on" && !hasAccountKey(opts, readCredentials(CREDENTIALS(), false))) await prepareOffline();
  const settings = readLocal();
  if ((action === "on" || action === "off") && (opts.args.includes("--fast") || settings.engine === "blood")) {
    const fast = opts.args.includes("--fast");
    if (fast && (!savedOffline() || process.env.MEMRO_API_KEY)) throw Error("Fast mode requires memro connect --offline with no account key.");
    const { switchEngine } = await import("./local-fast.js");
    await switchEngine({ fast, enabled: action === "on" });
    ui.line(fast ? "Experimental Blood coordinator started. Keyword search only. Use memro local on for Node semantic search."
      : action === "on" ? "Node selected. The next edit starts the coordinator." : "Fast mode stopped. Node is the default again.");
    return;
  }
  if (action === "on" || action === "off") {
    fs.mkdirSync(path.dirname(localFile()), { recursive: true });
    fs.writeFileSync(localFile(), JSON.stringify({ ...settings, enabled: action === "on" }, null, 2) + "\n", { mode: 0o600 });
    if (action === "on") {
      // Tools connected before this version have the hook but not the coordinator.
      const hooks = path.dirname(HOOK_FILE());
      if (!fs.existsSync(path.join(hooks, "memro-local.mjs"))) installHookFiles(hooks);
      ui.line("Local coordination is on. Your agents' hooks start the coordinator on their next edit;");
      ui.line(ui.c.dim(savedOffline() ? "claims stay on this machine." : "claims on this machine stay here, and a summary syncs to Memro every few seconds."));
    } else {
      if (settings.pid) try { process.kill(settings.pid); } catch { /* not running */ }
      ui.line(savedOffline() ? "Local coordination is off." : "Local coordination is off. Hooks claim files through Memro directly again.");
    }
    return;
  }
  if (action === "share") {
    const share = opts.args[1];
    if (share !== "on" && share !== "off") throw new Error("Usage: npx memro-cli local share on|off");
    fs.mkdirSync(path.dirname(localFile()), { recursive: true });
    fs.writeFileSync(localFile(), JSON.stringify({ ...settings, share_intents: share === "on" }, null, 2) + "\n", { mode: 0o600 });
    // The coordinator reads this when it starts; the next edit starts it again.
    if (settings.pid) try { process.kill(settings.pid); } catch { /* not running */ }
    ui.line(share === "on"
      ? "Your agents' tasks sync to Memro with their files, so teammates see what each is doing."
      : "Only file names and folders leave this machine now; what each agent is doing stays here.");
    return;
  }
  if (action === "tasks") {
    const tasks = opts.args[1];
    if (tasks !== "on" && tasks !== "off") throw new Error("Usage: npx memro-cli local tasks on|off");
    fs.mkdirSync(path.dirname(localFile()), { recursive: true });
    fs.writeFileSync(localFile(), JSON.stringify({ ...settings, start_tasks: tasks === "on" }, null, 2) + "\n", { mode: 0o600 });
    ui.line(tasks === "on"
      ? "An agent here that is idle or finishes its turn starts its next task from your own account. Teammates' tasks only show a notice."
      : "Agents here only show a notice when a task is assigned to them.");
    return;
  }
  if (action === "remote") {
    const remote = opts.args[1];
    if (remote !== "on" && remote !== "off") throw new Error("Usage: npx memro-cli local remote on|off");
    fs.mkdirSync(path.dirname(localFile()), { recursive: true });
    fs.writeFileSync(localFile(), JSON.stringify({ ...settings, remote_control: remote === "on" }, null, 2) + "\n", { mode: 0o600 });
    // As above: the coordinator reads this when it starts.
    if (settings.pid) try { process.kill(settings.pid); } catch { /* not running */ }
    ui.line(remote === "on"
      ? "You can now prompt this machine's agents, and approve or deny Claude Code's permission prompts, from your other devices. Teammates can't."
      : "This machine no longer accepts prompts or approvals from your other devices.");
    if (remote === "on" && !settings.enabled) ui.line(ui.c.dim("It needs local coordination: npx memro-cli local on"));
    return;
  }
  if (action !== "status") throw new Error("Usage: npx memro-cli local on|off|status|share on|off|remote on|off|tasks on|off");
  let running = false;
  let syncMode = "batch";
  if (settings.port) {
    const res = await fetch(`http://127.0.0.1:${settings.port}/health`, { signal: AbortSignal.timeout(500) }).catch(() => null);
    running = !!res?.ok;
    if (running && settings.token) {
      const status = await fetch("http://127.0.0.1:" + settings.port + "/coordination/status", {
        headers: { Authorization: "Bearer " + settings.token },
        signal: AbortSignal.timeout(500),
      }).catch(() => null);
      if (status?.ok) syncMode = (await status.json()).mode || "batch";
    }
  }
  ui.line(`Local coordination: ${settings.enabled ? "on" : "off"}${settings.enabled ? (running ? `, running on 127.0.0.1:${settings.port}` : ", not running (the next edit starts it)") : ""}`);
  try {
    const state = JSON.parse(fs.readFileSync(path.join(path.dirname(localFile()), "local-state.json"), "utf8"));
    showHandoffCleanup(state.handoff_cleanup);
  } catch { /* no local snapshot yet */ }
  if (settings.engine === "blood") ui.warn("Experimental Blood coordinator. Keyword search only. Run memro local on to restore Node.");
  if (settings.machine_id) ui.line(ui.c.dim(`This machine: ${settings.machine_id}`));
  if (settings.enabled) ui.line(ui.c.dim("Sync mode: " + syncMode));
  ui.line(ui.c.dim(`Start assigned tasks: ${settings.start_tasks === true ? "on" : "off (npx memro-cli local tasks on)"}`));
  ui.line(ui.c.dim(`Prompts and approvals from your other devices: ${settings.remote_control === true ? "accepted" : "off (npx memro-cli local remote on)"}`));
  if (settings.share_intents === false) ui.line(ui.c.dim("What agents are doing stays on this machine; only file names and folders sync."));
}

// Quick commands that end with a line about a newer memro-cli; long-running and
// full-screen ones (board, local, run, gateway, …) never print it.
const UPDATE_NOTICE_COMMANDS = new Set(["connect", "status", "doctor", "agents", "machines", "conflicts", "timeline", "summary",
  "remember", "recall", "send", "note", "plan", "release", "rules", "land"]);

async function quickstart(args) {
  const { chooseTool, demonstrateMemory } = await import("./quickstart.js");
  const tool = await chooseTool(args);
  if (!tool) return;
  const file = tool.file("user", process.cwd());
  const saved = readCredentials(CREDENTIALS(), false);
  const server = readServer(file);
  if (hasAccountKey({}, saved) || saved?.local_stack || (server && !server.offline) ||
      (fs.existsSync(CREDENTIALS()) && saved?.mode !== "local")) {
    throw Error("Quickstart needs a local profile. Your current connection is unchanged. Run memro demo to try a temporary memory.");
  }
  await prepareOffline();
  ui.intro("Memro", "Local setup · " + tool.name);
  const hooked = new Set();
  if (saved?.mode === "local" && server?.offline) {
    ui.ok(tool.name, "Local memory is already configured");
    if (checkHooks({ tool: tool.id }).configured) hooked.add(tool.id);
  } else {
    const opts = { quickstart: true, memory: true, instructions: true, hooks: readLocal().enabled !== false };
    const ok = installLocalTools(opts, { targets: [tool], scope: "user", cwd: process.cwd(), hooked });
    if (!ok || !readServer(file)?.offline) throw Error("Could not configure " + tool.name + ". Run memro doctor for details.");
    if (!saved) saveCredentials({ mode: "local" });
    if (opts.hooks) enableLocalCoordination();
  }
  demonstrateMemory(readServer(file)?.profile);
  ui.outro("Open or restart " + tool.name + " to load Memro.", ...codexHooksNote(hooked));
}

export async function main(argv) {
  if (argv[0] === "quickstart") return quickstart(argv.slice(1));
  // Don't refresh hooks, open the keychain or check the network on a version query.
  if (["--version", "-v", "update"].includes(argv[0])) {
    const { updateCommand } = await import("./update.js");
    return updateCommand(argv, cliVersion());
  }
  if (argv[0] === "duplicates") return (await import("./duplicates.js")).duplicates(argv.slice(1));
  const opts = parseArgs(argv);
  if (opts.command === "embeddings" && (["status", "rebuild"].includes(opts.args[0]) ||
      (opts.args[0] === "use" && opts.args[1] === "keywords"))) {
    const status = opts.args[0] === "status";
    const rebuild = opts.args[0] === "rebuild";
    if (opts.args.length !== (status || rebuild ? 1 : 2)) throw Error("Usage: memro embeddings status | rebuild | use keywords");
    if (!savedOffline() || opts.apiExplicit || opts.key || process.env.MEMRO_API_KEY) {
      if (status && !opts.apiExplicit && !opts.key && !process.env.MEMRO_API_KEY && !process.env.MEMRO_API_URL &&
          readCredentials(CREDENTIALS(), false)?.local_stack) {
        const { localStack } = await import("./local-stack.js");
        return ui.report(await localStack("status"));
      }
      throw Error("Choose Light storage in memro connect first. For Docker use memro local status.");
    }
    if (rebuild) {
      await prepareOffline();
      const { rebuildLight } = await import("./light-rebuild.js");
      const result = await rebuildLight(memoryFile(), (done, total) => {
        if (done === 0 || done % 100 === 0) ui.line("Rebuilding Light index · " + done + " of " + total);
      });
      ui.line(result.count ? "Light index rebuilt · " + result.count + " indexed" : "No local notes to rebuild.");
      if (result.restart) ui.warn(restartOffline);
      return;
    }
    const { configureLight, lightSearchStatus } = await import("./light-search.js");
    if (status) return ui.report(lightSearchStatus(memoryFile()));
    requireSqlite();
    await configureLight(path.dirname(memoryFile()), { provider: "keywords" });
    return ui.line("Saved keywords-only search. Existing notes, models and vectors are unchanged.");
  }
  if (opts.command === "embeddings" && opts.args[0] === "use") {
    const [, provider, flag, name] = opts.args;
    if (provider !== "local" || flag !== "--model" || !name || opts.args.length !== 4) {
      throw Error("Usage: memro embeddings use local --model <name> [--yes]");
    }
    const { localModel } = await import("./light-model.js");
    const profile = localModel(name);
    if (!offline()) throw Error("Choose Light storage in memro connect first.");
    requireSqlite();
    const detail = profile.model + " · " + (profile.bytes / 1e6).toFixed(1) + " MB from Hugging Face and jsDelivr";
    if (!opts.yes) {
      if (!interactive()) throw Error(detail + ". Pass --yes to download and use this model.");
      const answer = await pickOne([{ value: "use", label: "Download and use this model" },
        { value: "cancel", label: "Cancel" }], { title: detail });
      if (answer?.value !== "use") return ui.cancelled("Nothing changed.");
    }
    const { configureLight } = await import("./light-search.js");
    // This command returns before the usual CLI hook refresh. A user upgrading
    // from keyword-only search may run it as their first command.
    autoUpdateHooks();
    await configureLight(path.dirname(memoryFile()), { provider: "local", model: profile.model });
    const target = await offlineCoordinator().catch(err => {
      if (!(err instanceof CoordinatorError)) throw err;
      ui.report("Model saved. " + err.message);
      return null;
    });
    if (!target) return;
    if (!target.localEmbeddings) {
      return ui.warn("Model saved. The running coordinator cannot confirm local embedding support. " + restartOffline);
    }
    return ui.line("Reindexing in the background. Keyword search stays available.");
  }
  if (opts.command === "embeddings") return (await import("./embedding-choices.js")).embeddings(opts.args);
  if (opts.command === "migration") {
    const creds = readCredentials(CREDENTIALS(), false);
    if (!offline(creds) || creds?.local_stack || creds?.api_key || opts.apiExplicit || opts.key || process.env.MEMRO_API_URL) {
      throw Error("Migration claims require offline mode on this machine.");
    }
    const { migrationCommand } = await import("./migration-command.js");
    return migrationCommand(opts, senderOf(opts.from || process.env.MEMRO_SESSION));
  }
  if (opts.command === "mcp") return (await import("./mcp-local.js")).serveMCP(opts.tools);
  if (opts.command === "tour") return (await import("./tour.js")).tour();
  if (opts.command === "demo") return (await import("./demo.js")).demo();
  if (opts.command !== "disconnect") autoUpdateHooks();
  // Don't contact npm while a new user is still choosing local or hosted.
  const choosingMode = opts.command === "connect" && interactive() && !opts.yes && !opts.clients && !opts.apiExplicit;
  const listingTasks = opts.command === "task" && opts.args[0] === "list";
  const notice = !choosingMode && (UPDATE_NOTICE_COMMANDS.has(opts.command) || listingTasks)
    ? updateNotice({ current: cliVersion(), offline: opts.offline || offline() || !!readCredentials(CREDENTIALS(), false)?.local_stack }).catch(() => "") : null;
  const result = await runCommand(opts);
  const line = await notice;
  if (line) console.error(`\n${ui.c.dim(line)}`);
  return result;
}

const cliVersion = () => JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

async function runCommand(opts) {
  if (["board", "run"].includes(opts.command) && opts.apiExplicit) {
    // Match memrod.loadConfig: an environment key alone keeps the saved URL.
    const saved = loadCredentials();
    const effective = process.env.MEMRO_API_URL || saved?.api_url || ENVIRONMENTS.prod;
    if (!sameAPI(opts.api, effective) || (!process.env.MEMRO_API_KEY && otherServer(opts, saved))) {
      throw new Error(`\`${opts.command}\` works with the server this machine is connected to, not ${opts.api}. ` +
        `Run \`npx memro-cli connect --api ${opts.api}\` first${opts.command === "board" ? ", or use \`npx memro-cli agents\` with the same flags" : ""}.`);
    }
  }
  switch (opts.command) {
    case "init": return init(opts);
    case "connect": return connect(opts);
    case "status": return status(opts);
    case "doctor": return doctor(opts);
    case "disconnect": return disconnect(opts);
    case "events":
    case "agent": {
      if ((opts.command === "events") !== (opts.args[0] === "--watch")) throw Error("Use memro events --watch.");
      const { agentCommand } = await import("./agent-events.js");
      return agentCommand(opts.args, async () => {
        if (!(readLocal().enabled ?? savedOffline())) throw Error("Enable local coordination with memro local on or memro connect --offline.");
        return offlineCoordinator({ installed: true });
      });
    }
    case "conflicts":
    case "machines":
    case "agents": return agents(opts);
    case "timeline": return timeline(opts);
    case "summary": return summary(opts);
    case "remember": return remember(opts);
    case "recall": return recall(opts);
    case "board":
      if (opts.args.length) {
        if (opts.web || opts.why) throw Error("Choose --queue, --web or --why.");
        if (!opts.args.includes("--repo")) throw new Error("Use memro board --queue <owner/repo>.");
        const { api, key } = account(opts);
        return taskCommand(["queue", ...opts.args], { api, key, out: queue => console.log(renderQueue(queue)) });
      }
      if (opts.web && opts.why) throw Error("Choose either --web or --why.");
      if (opts.why) return agents(opts);
      if (opts.web) return webBoard();
      if (!interactive()) return agents(opts);
      if (offline() && !otherServer(opts, loadCredentials())) {
        const { terminalBoard } = await import("./terminal-board.js");
        let session;
        try { session = senderOf(opts.from || process.env.MEMRO_SESSION); } catch { /* read-only */ }
        return terminalBoard(await boardTarget(), agentRows, session);
      }
      return board(opts, { dim: ui.c.dim, fallback: agents });
    case "share": {
      const { share } = await import("./share.js");
      const api = opts.apiExplicit ? opts.api : account(opts, { keyOptional: true }).api;
      return share(opts.args, api, personToken(api), request);
    }
    case "login": return login(opts, { api: account(opts, { keyOptional: true }).api });
    case "approve": return answer("yes", opts, { api: account(opts, { keyOptional: true }).api });
    case "deny": return answer("no", opts, { api: account(opts, { keyOptional: true }).api });
    case "listen": {
      const { api, key } = account(opts);
      const { listen, loadAdapter } = await import("./listen.js");
      const adapter = await loadAdapter(opts.adapter);
      const stop = new AbortController();
      const cancel = () => stop.abort();
      process.once("SIGINT", cancel);
      process.once("SIGTERM", cancel);
      try {
        return await listen((route, json, session) => request(api, route, {
          method: json ? "POST" : "GET", key, json, headers: { "X-Session-Id": session }, signal: AbortSignal.timeout(10000),
        }), adapter, { signal: stop.signal });
      } finally {
        process.off("SIGINT", cancel);
        process.off("SIGTERM", cancel);
      }
    }
    case "send": return send(opts);
    case "note": return note(opts);
    case "plan": return plan(opts);
    case "release": return release(opts);
    case "allow": {
      const minutes = opts.args.includes("--minutes") ? Number(opts.args[opts.args.indexOf("--minutes") + 1]) : 10;
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 120) throw new Error("--minutes must be between 1 and 120");
      const dir = opts.args.find((a, i) => !a.startsWith("--") && opts.args[i - 1] !== "--minutes") || process.cwd();
      const { root, until } = coordinationAllowWorktree(dir, minutes);
      console.log(`Other sessions may change ${root} until ${until.toLocaleTimeString()}.`);
      return;
    }
    case "claim": return claimResource(opts);
    case "unclaim": return unclaimResource(opts);
    case "rules": return rules(opts);
    case "skills": {
      const { api, key } = account(opts);
      if (!key) throw new Error("Skill sync needs a connected Memro server. Local file mode has no skills API.");
      return skillsCommand(opts.args, { request: (route, options) => request(api, route, options), key, person: personToken(api),
        project: projectOf(process.cwd()), ask: interactive() ? askLine : null });
    }
    case "land": return land(opts);
    case "local": return local(opts);
    case "ssh": return sshCommand(opts, { api: opts.api, token: await workspaceSSHSession(opts) });
    case "run": return run(opts, { dim: ui.c.dim });
    case "task": {
      const { api, key } = account(opts);
      let session = "";
      try { session = senderOf(opts.from, opts.env); } catch { /* an agent without --from: the server uses its key */ }
      if (session === "user") session = "";
      if (["new", "check"].includes(opts.args[0])) {
        return taskOverlapCommand(opts.args, { api, key, cwd: process.cwd(), session, out: (value) => {
          console.log(typeof value === "string" ? value : JSON.stringify(value, null, 2));
        } });
      }
      const listingTasks = opts.args[0] === "list";
      const countOnly = listingTasks && opts.args.includes("--count");
      const all = listingTasks && (opts.args.includes("--all") || opts.args.includes("--state"));
      const args = listingTasks ? opts.args.filter(arg => arg !== "--count" && arg !== "--all") : opts.args;
      return taskCommand(args, { api, key,
        onAssigned: task => wakeAssigned(task, { lookup: to => agentStatus(api, key, to) }),
        humanToken: personToken(api), session, project: projectOf(process.cwd()), out: (value) => {
        if (opts.args[0] === "queue" && value?.verification === "incomplete") process.exitCode = 1;
        const formatted = listingTasks ? taskListText(value, countOnly, all) : null;
        console.log(formatted || JSON.stringify(value, null, 2));
      } });
    }
    case null:
    case "help": console.log(HELP); return;
    default: throw new Error(`Unknown command "${opts.command}". Try \`npx memro-cli --help\`.`);
  }
}
