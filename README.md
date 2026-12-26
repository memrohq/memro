<p align="center">
  <a href="https://memro.co">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="apps/dashboard/public/memro-wordmark-light.png">
      <img src="apps/dashboard/public/memro-wordmark-dark.png" width="320" alt="Memro">
    </picture>
  </a>
</p>

<h3 align="center">Shared memory and a live board for your coding agents</h3>

<p align="center">
  Claude Code, Codex, Cursor, Gemini CLI, Antigravity and more: on one machine or many, they stop overwriting each other and stop forgetting.
</p>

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

<p align="center">
  <img src="docs/assets/memro-coordination.gif" width="760" alt="Two agents reach for the same file. Memro lets one edit it and tells the other who holds it, so it waits instead of overwriting.">
</p>

---

Run more than one coding agent and they work blind. They edit the same file, redo work another agent finished, and forget what was decided in the last session or in another tool. **Memro gives them one memory, one set of rules and one board**, so they work like a team.

| Without Memro | With Memro |
|---|---|
| Two agents edit the same file; one overwrites the other | The second agent waits, and is told who holds the file |
| Each tool starts from zero | A decision made in Claude Code is recalled in Cursor tomorrow |
| "Never commit to main" is repeated in every chat | Said once, shown to every agent at every prompt |
| You switch terminals to see who needs you | `memro board` shows every agent on every machine |

## Quickstart

```bash
npx memro-cli connect    # pick your tools, sign in once
```

Then tell an agent *"Remember that we deploy on Tuesdays"*, open a new session in any tool, and ask when you deploy.

<details>
<summary><b>No account</b>: nothing leaves your machine</summary>

```bash
npx memro-cli connect --offline
```

Agents on this machine see each other, get warned before editing the same file, and can message each other. Later, `npx memro-cli connect` moves everything into an account.
</details>

<details>
<summary><b>Self-hosted</b> with Docker</summary>

```bash
git clone https://github.com/memrohq/memro && cd memro
cp .env.example .env && docker compose up -d     # API on :8081, dashboard on :5173
```

See [self-hosting](docs/self-hosting.md) for production setups.
</details>

## What you get

### One memory for every tool

What one agent learns, every later session can recall, in any tool. On LongMemEval, Memro's search finds the conversation an answer needs in its top 10 results 90% of the time ([method and caveats](https://github.com/memrohq/memro/pull/131#issuecomment-7363305992)).

<p align="center">
  <img src="docs/assets/memro-aha.gif" width="680" alt="Cursor forgets the deploy day decided in Claude Code; with Memro, a new Cursor session recalls it.">
</p>

### Rules every agent follows

Say "always…" or "never…" once. It's saved to `.memro/rules.md` and shown to every agent at every prompt. In our test, agents shown a rule this way followed it 150/150 times, against 58/150 with search alone ([benchmark](docs/benchmarks/journal/2026-11-19-relay-rule-depth.md)).

### No overwritten work

Before an agent edits a file, its hook claims it. In the same checkout the edit waits; in another worktree it goes ahead with a merge-conflict warning, including semantic ones, such as a changed function signature another branch calls. `memro land` merges branches one at a time.

### See and steer every agent

`memro board` is a live view of every agent on every machine: what it's doing, which files it holds, and what needs you. `memro send` messages an agent and wakes it if it's idle. The desktop and mobile apps show the same view.

### Teams

Share rules and memory with teammates under clear boundaries. Personal memory stays private unless you promote it.

## How it works

```
  Claude Code   Codex   Cursor   Antigravity   …        your agents
       │          │        │          │
       └─ hooks ──┴─ MCP ──┴──────────┘                  added by `memro connect`
                     │
          local coordinator (one per machine)            file claims in milliseconds
                     │
              Memro server                               memory, the board, messages
     (Memro Cloud, self-hosted, or none: --offline)
```

`memro connect` adds two things to each tool: **hooks** that run on every prompt and edit, and an **MCP server** with `remember` and `recall`. On every prompt the hook tells the agent who else is working, which rules apply and any messages for it. More in [how coordination works](docs/coordination-guarantees.md).

## Supported tools

Claude Code · Codex · Cursor · Gemini CLI · Antigravity · OpenCode · VS Code (Copilot) · Windsurf · Claude Desktop

They work in a plain terminal, herdr, T3 Code or Orca. Claude Code also has a plugin: `/plugin install memro --marketplace memrohq/memro`.

## Common commands

| Command | What it does |
|---|---|
| `npx memro-cli connect` | Add Memro to your tools |
| `npx memro-cli agents` | List every agent, its status and the files it holds |
| `npx memro-cli board` | Live view in the terminal: agents, files, conflicts, inbox |
| `npx memro-cli send <agent> "…"` | Message an agent (`--urgent` stops its next step) |
| `npx memro-cli remember "…"` / `recall …` | Save or find a fact |
| `npx memro-cli doctor` | Check that every tool is set up and reporting |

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

No. `npx memro-cli connect --offline` keeps everything on your machine. An account adds memory and the board across machines, teammates and the apps.
</details>

<details>
<summary><b>How is this different from CLAUDE.md or AGENTS.md?</b></summary>

Those files are read by one tool at the start of a session. Memro's rules reach every connected tool at every prompt, and its memory grows as agents work, across sessions and tools.
</details>

<details>
<summary><b>Will it slow my agents down?</b></summary>

File claims go to a coordinator on your own machine and take milliseconds. Our [benchmarks](docs/benchmarks/README.md) include the cases where Memro is slower.
</details>

## Learn more

[Concepts](docs/concepts.md) · [Coordination](docs/coordination-guarantees.md) · [Connect several machines](docs/connect-machines.md) · [API reference](docs/api-reference.md) · [MCP server](docs/mcp.md) · [Benchmarks](docs/benchmarks/README.md)

Translations: [Español](docs/i18n/README.es.md) · [简体中文](docs/i18n/README.zh-CN.md) · [Français](docs/i18n/README.fr.md) · [日本語](docs/i18n/README.ja.md) · [Deutsch](docs/i18n/README.de.md) · [Português (Brasil)](docs/i18n/README.pt-BR.md)

## Contributing

```bash
docker compose up -d db
cd server && MEMRO_TEST_DATABASE_URL=postgres://memro:memro@localhost:55432/memro go test ./...
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Issues labelled `good first issue` are kept for new contributors.

## License

Source available under [PolyForm Noncommercial 1.0.0](LICENSE): free for personal, research and other non-commercial use, including self-hosting. Commercial use runs on [Memro Cloud](https://memro.co/pricing/) or a commercial license (subal@memro.co).
