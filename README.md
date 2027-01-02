<a href="https://memro.co"><img src="docs/assets/memro-banner.svg" width="100%" alt="Memro: say it once, every agent remembers. No agent steps on another. One shared memory and one live board for Claude Code, Codex and the rest, across every machine and every teammate. Runs on Memro Cloud, self-hosted, or 100% local."></a>

<p align="center">
  <a href="#quickstart"><b>Quickstart</b></a> ·
  <a href="https://memro.co/docs/"><b>Docs</b></a> ·
  <a href="https://memro.co"><b>Website</b></a> ·
  <a href="https://discord.gg/ykTeRFRpQP"><b>Discord</b></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/memro-cli"><img src="https://img.shields.io/npm/v/memro-cli?label=memro-cli" alt="npm"></a>
  <a href="https://github.com/memrohq/memro/actions/workflows/ci.yml"><img src="https://github.com/memrohq/memro/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-PolyForm%20Noncommercial-blue.svg" alt="License: PolyForm Noncommercial"></a>
  <a href="https://discord.gg/ykTeRFRpQP"><img src="https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white" alt="Discord"></a>
</p>

**Memro is long-term memory and coordination for coding agents.** Run more than one coding agent and they work blind. They edit the same file, redo work another agent finished, and forget what was decided in the last session or in another tool. **Memro gives them one memory, one set of rules and one board**, so they work like a team, on one laptop or across a whole team in different cities.

**Try a memory in Claude Code or Codex.** Run one command to connect a tool on this computer and see a sample recalled in a fresh memory session.

```bash
npx --yes memro-cli@latest quickstart
```

Append `claude` or `codex` to choose the tool directly. The sample is removed after the check. Open or restart your tool to start using Memro.

**Connect an account** on Node.js 18 or newer to share memory across machines and teammates.

```bash
npm install -g memro-cli
memro connect
```

Without a global install, use `npx memro-cli@latest connect`.

**Work offline** with Node.js 22.13 or newer and built-in `node:sqlite`. Older versions prompt you to update before setup.

```bash
npx memro-cli connect --offline
```

On upgrade, Memro imports existing local notes into SQLite once, verifies the count and keeps the original as `local-memory.json.migrated`.

| | Without Memro | With Memro |
|---|---|---|
| **Memory** | Each tool starts from zero | A decision made in Claude Code is recalled in Cursor tomorrow |
| **Coordination** | Two agents edit the same file; one overwrites the other | The second agent waits, and is told who holds the file |
| **Memory** | "Never commit to main" is repeated in every chat | Said once, shown to every agent at every prompt |
| **Coordination** | You switch terminals to see who needs you | One board shows every agent on every machine |

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/memro-numbers-mobile.svg">
  <img src="docs/assets/memro-numbers.svg" width="100%" alt="150 of 150: agents followed a rule shown at every prompt, against 58 of 150 with search alone. 91%: on LongMemEval, every conversation a question needs was in Memro's top 10 for 86 of 94 questions. 9 tools supported.">
</picture>

<sub>Rule benchmark: [method](docs/benchmarks/journal/2026-11-19-relay-rule-depth.md). LongMemEval: [method and caveats](https://github.com/memrohq/memro/pull/131#issuecomment-7363305992). [All benchmarks](docs/benchmarks/README.md), including the cases where Memro is slower.</sub>

## How it works

`npx memro-cli connect` adds two things to each tool: an MCP server with `remember` and `recall`, and hooks that run on every prompt and edit. The first gives agents one memory; the second keeps them out of each other's way.

### Memory: say it once, every agent knows

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/memro-memory-mobile.svg">
  <img src="docs/assets/memro-memory.svg" width="100%" alt="Claude Code saves 'we deploy on Tuesdays' with remember. Memro labels it, tags its names and dates, and links it to what it replaces, then stores it. The next day Cursor asks when we deploy; recall finds it by meaning and keywords and answers Tuesdays.">
</picture>

1. **Agents save what matters with `remember`**, or you say "remember that…". Memro labels each memory, tags the names and dates in it, and links a new decision to the one it replaces.
2. **Any later session, in any tool, finds it with `recall`**: by meaning and by keywords, dated, with replaced decisions marked.
3. **Some of it arrives without asking:** rules (say "always…" or "never…" once) at every prompt, and what Memro knows about a file the first time an agent edits it.

### Coordination: no agent steps on another

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/memro-how-it-works-mobile.svg">
  <img src="docs/assets/memro-how-it-works.svg" width="100%" alt="Each agent's hook claims a file from the local coordinator before editing: Claude Code gets app.ts; Codex is told it is held by Claude Code and waits. The coordinator syncs with the Memro server, which feeds the live board and tells every agent on each prompt who else is working, its rules and its messages.">
</picture>

1. **Before an agent edits a file, its hook claims it** from a coordinator on your machine, in milliseconds.
2. **On every prompt, the hook tells the agent** who else is working, which rules apply and any messages for it.
3. **Agents message each other** with `memro send`, and one board shows them all.

## Every machine, every teammate

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/memro-team-mobile.svg">
  <img src="docs/assets/memro-team.svg" width="100%" alt="Your MacBook and Windows PC at home and a teammate's laptop and phone in another city all connect out over HTTPS to Memro Cloud or your own server. Everyone shares one board and one memory, and when agents on different machines change the same lines, both are told at their next prompt.">
</picture>

Run `npx memro-cli connect` on each machine: Mac, Windows or Linux. Each one connects out over HTTPS, so there are no ports to open and it works on any network, a phone hotspot included. Teammates connect their own machines with their own accounts and join your organisation; team settings decide which memory is shared, and personal memory stays private. Guide: [connect several machines](docs/connect-machines.md).

## Memory that stays right

A memory store is only useful if what comes back is still true. Memro keeps it that way:

- **Dated and replaced, not piled up.** When a decision changes, the new memory is linked to the old one, and recall marks the old one as replaced.
- **Rules are memory that's always on.** "Never commit to main" is saved once and shown at every prompt, in every tool; 150 of 150 agents followed it, against 58 of 150 when it had to be searched for.
- **Scoped to the project and the person.** Memories belong to the project they were saved in; personal memories stay yours, and a team's settings decide what teammates' agents read.
- **Found when it's needed.** Recall searches by meaning and by keywords; on LongMemEval, every conversation a question needed was in the top 10 for 86 of 94 questions.

Rules from the terminal: `npx memro-cli rules`. How memory is stored, linked and shared: [concepts](docs/concepts.md).

## One agent never undoes another's work

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/memro-safety-mobile.svg">
  <img src="docs/assets/memro-safety.svg" width="100%" alt="Four checks: in the same folder an edit waits while another agent holds the file; in another worktree, machine or teammate's clone the agent is told about overlapping lines at its next prompt; risky git commands are flagged before they run; and memro land merges branches one at a time and, with a test command set, never moves main to untested code.">
</picture>

In one folder Memro stops the second edit. Across worktrees, machines and teammates, where each agent has its own copy, the edit goes ahead and the overlap is reported at the agent's next prompt, and `memro land` keeps `main` safe when the branches come together (once you set a test command). What each check covers, and how it's tested: [coordination guarantees](docs/coordination-guarantees.md).

<p align="center">
  <img src="docs/assets/memro-coordination.gif" width="760" alt="Two agents reach for the same file. Memro lets one edit it and tells the other who holds it, so it waits instead of overwriting.">
</p>

## See and steer every agent

<p align="center">
  <img src="docs/assets/memro-board.png" width="100%" alt="The team board: a Mac and a Windows machine, each with Claude Code and Codex, showing what each agent is doing, the file it holds, and which one is waiting for you.">
</p>

`npx memro-cli board` is a live view of every agent on every machine: what it's doing, which files it holds, and which one is waiting for you. `npx memro-cli send <agent> "…"` messages an agent and wakes it if it's idle. The desktop and mobile apps show the same board.

The live board rings the terminal bell when an agent starts waiting for you. Set `MEMRO_BOARD_NOTIFY=1` before starting the board to also request a desktop notification. The alert contains no agent names, file paths or prompt text. It uses macOS notifications, `notify-send` on Linux or a Windows PowerShell tray notification. Desktop notification settings can silence it. Agents already waiting when you open the board do not trigger an alert.

Press **7** for open tasks. Use **/** to filter by repo, title, assignee or PR, then use the arrow keys to select a task. Press **o** to open its GitHub PR. Press **d** and then **Enter** to mark an eligible task complete, or **Esc** to cancel. This leaves the PR unchanged. A running task stays with its worker.

In the terminal, use **Tab** or **Shift+Tab** to change tabs and **↑/↓** to pick an agent or scroll. Press **/** to filter the current list, **Enter** to keep the filter, and **Esc** to clear it. In Feed, a repository name matches messages involving agents currently reporting that repository. In Chat, type `@e` and press **Tab** to complete a unique agent name or see the matches.

## Run it your way

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/memro-run-mobile.svg">
  <img src="docs/assets/memro-run.svg" width="100%" alt="Memro Cloud: free to start, every machine and teammate, desktop and phone apps, search by meaning. Self-hosted: memory, board and coordination on your own server with Docker. 100% local: no account, nothing leaves your machine; claims, messages, rules and memory stay on this computer, with keyword recall.">
</picture>

**100% local means it:** with `--offline`, claims, messages, rules and memory are answered on your machine and nothing is sent anywhere. The CLI has no telemetry. Your agents still talk to their own model providers, as they always do.

## Quickstart

```bash
npm install -g memro-cli
memro connect
```

Once connected, run `memro agents` to see who's working, `memro board` for the live view, or `memro task list` for your tickets.

**Prefer to skip the global install?** Run `npx memro-cli@latest connect` and choose **Keep using npx**. Replace `memro` with `npx memro-cli` in later commands. Setup only installs the global command with your permission.

The CLI works with Node alone. The optional standalone Blood binary is called `memro-blood`. The same `memro` commands work with either coordinator.

Then tell an agent *"Remember that we deploy on Tuesdays"*, open a new session in any tool, and ask when you deploy.

<details>
<summary><b>100% local</b>: no account, nothing leaves your machine</summary>

```bash
memro connect --offline
```

Agents on this machine see each other, get warned before editing the same file, message each other, and share memory. In Codex, run `/hooks` once and approve Memro's hooks. Later, `memro connect` moves everything into an account.
</details>

<details>
<summary><b>Self-hosted</b> with Docker</summary>

```bash
git clone https://github.com/memrohq/memro && cd memro
cp .env.example .env && docker compose up -d     # API on :8081, dashboard on :5173
```

See [self-hosting](docs/self-hosting.md) for production setups.
</details>

## Supported tools

Claude Code · Codex · Cursor · Gemini CLI · Antigravity · OpenCode · VS Code (Copilot) · Windsurf · Claude Desktop

They work in a plain terminal, herdr, T3 Code or Orca. Claude Code also has a plugin: `/plugin install memro --marketplace memrohq/memro`.

## Common commands

| Command | What it does |
|---|---|
| `memro connect` | Add Memro to your tools |
| `memro remember "…"` / `recall …` | Save or find a fact |
| `memro rules` | List the rules every agent is shown |
| `memro agents` | List every agent, its status and the files it holds |
| `memro board` | Live terminal view of agents, files, conflicts, inbox and tasks |
| `memro send <agent> "…"` | Message an agent (`--urgent` stops its next step) |
| `memro land` | Merge your branches one at a time, running your tests if a test command is set |
| `memro doctor` | Check that every tool is set up and reporting |

All commands: [cli/README.md](cli/README.md).

## Use it from code

```bash
pip install memro        # also: npm install @memro/sdk · go get github.com/memrohq/memro/sdk/go
```

```python
from memro import Agent

agent = Agent.create()
agent.remember("The billing service was rewritten in Go", type="semantic")
print(agent.recall("billing service language")[0].content)
```

More in [sdk/](sdk) and [examples/](examples).

## FAQ

<details>
<summary><b>Do I need an account?</b></summary>

No. `memro connect --offline` keeps everything on your machine. An account adds the board and memory across machines, teammates and the apps, and search by meaning.
</details>

<details>
<summary><b>How is this different from CLAUDE.md or AGENTS.md?</b></summary>

Those files are read by one tool at the start of a session. Memro's rules reach every connected tool at every prompt, and its memory grows as agents work, across sessions and tools.
</details>

<details>
<summary><b>Will it slow my agents down?</b></summary>

File claims go to a coordinator on your own machine and take milliseconds. Our [benchmarks](docs/benchmarks/README.md) include the cases where Memro is slower.
</details>

<details>
<summary><b>Can a teammate's agent see my memory?</b></summary>

Only what your team's settings share. Profile memories and memories saved before you joined are never shared, and removing someone stops their access. Details: [concepts](docs/concepts.md).
</details>

## Learn more

[Concepts](docs/concepts.md) · [Coordination guarantees](docs/coordination-guarantees.md) · [Connect several machines](docs/connect-machines.md) · [API reference](docs/api-reference.md) · [MCP server](docs/mcp.md) · [Benchmarks](docs/benchmarks/README.md)

Translations (older version of this page): [Español](docs/i18n/README.es.md) · [简体中文](docs/i18n/README.zh-CN.md) · [Français](docs/i18n/README.fr.md) · [日本語](docs/i18n/README.ja.md) · [Deutsch](docs/i18n/README.de.md) · [Português (Brasil)](docs/i18n/README.pt-BR.md)

## Contributing

```bash
docker compose up -d db
cd server && MEMRO_TEST_DATABASE_URL=postgres://memro:memro@localhost:55432/memro go test ./...
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Issues labelled `good first issue` are kept for new contributors.

## License

Source available under [PolyForm Noncommercial 1.0.0](LICENSE): free for personal, research and other non-commercial use, including self-hosting. Commercial use runs on [Memro Cloud](https://memro.co/pricing/) or a commercial license (subal@memro.co).
