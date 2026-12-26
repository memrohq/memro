# Memro

**English** | [Español](docs/i18n/README.es.md) | [简体中文](docs/i18n/README.zh-CN.md) | [Français](docs/i18n/README.fr.md) | [日本語](docs/i18n/README.ja.md) | [Deutsch](docs/i18n/README.de.md) | [Português (Brasil)](docs/i18n/README.pt-BR.md)

**Shared memory and a live board for your coding agents**: Claude Code, Codex, Cursor, Gemini CLI, Antigravity and more, on one machine or many.

```bash
npx memro-cli connect
```

<p align="center">
  <img src="docs/assets/memro-coordination.gif" width="720" alt="Two agents reach for the same file. Memro lets one edit it and tells the other who holds it, so it waits instead of overwriting.">
</p>

[Website](https://memro.co) · [Docs](https://memro.co/docs/) · [Discord](https://discord.gg/ykTeRFRpQP)

[![npm](https://img.shields.io/npm/v/memro-cli?label=memro-cli)](https://www.npmjs.com/package/memro-cli)
[![CI](https://github.com/memrohq/memro/actions/workflows/ci.yml/badge.svg)](https://github.com/memrohq/memro/actions/workflows/ci.yml)
[![License: PolyForm Noncommercial](https://img.shields.io/badge/License-PolyForm%20Noncommercial-blue.svg)](LICENSE)

## The problem

Run more than one coding agent and they work blind. They edit the same file, redo work another agent finished, and forget what was decided in the last session or in another tool. You end up re-explaining the project and switching between terminals to see who needs you.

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

1. **`memro connect` adds two things to each tool:** hooks that run on every prompt and edit, and an MCP server with `remember` and `recall`.
2. **Before an agent edits a file, its hook claims it.** If another agent holds that file in the same checkout, the edit waits. In another worktree it goes ahead with a merge-conflict warning.
3. **On every prompt, the hook tells the agent** who else is working, which rules apply and any messages for it.
4. **Memory is shared across tools and sessions.** What one agent learns, every later session can recall.

## What you get

- **One memory for every tool.** A decision made in Claude Code is recalled in Cursor tomorrow. On LongMemEval, Memro's search finds the conversation an answer needs in its top 10 results 90% of the time ([method and caveats](https://github.com/memrohq/memro/pull/131#issuecomment-7363305992)).
- **Rules every agent follows.** Say "always…" or "never…" once; it's saved to `.memro/rules.md` and shown to every agent at every prompt. In our test, agents shown a rule this way followed it 150/150 times, against 58/150 with search alone ([benchmark](docs/benchmarks/journal/2026-11-19-relay-rule-depth.md)).
- **No overwritten work.** File claims, conflict warnings across worktrees (including semantic ones, such as a changed function signature another branch calls), and `memro land` to merge branches one at a time.
- **See and steer every agent.** `memro board` shows a live view of every agent on every machine. `memro send` messages one, and wakes it if it's idle. The desktop and mobile apps show the same view.
- **Teams.** Share rules and memory with teammates under clear boundaries; personal memory stays private unless you promote it.

<p align="center">
  <img src="docs/assets/memro-aha.gif" width="720" alt="Cursor forgets the deploy day decided in Claude Code; with Memro, a new Cursor session recalls it.">
</p>

## Quickstart

**Memro Cloud** (free to start):

```bash
npx memro-cli connect    # pick your tools, sign in once
npx memro-cli agents     # see your agents
```

Then tell an agent *"Remember that we deploy on Tuesdays"*, open a new session in any tool, and ask when you deploy.

**No account, nothing leaves your machine:**

```bash
npx memro-cli connect --offline
```

Agents on this machine see each other, get warned before editing the same file, and can message each other. Later, `npx memro-cli connect` moves everything into an account.

**Self-hosted** (Docker):

```bash
git clone https://github.com/memrohq/memro && cd memro
cp .env.example .env && docker compose up -d     # API on :8081, dashboard on :5173
```

See [self-hosting](docs/self-hosting.md) for production setups.

## Supported tools

Claude Code, Codex, Cursor, Gemini CLI, Antigravity, OpenCode, VS Code (Copilot), Windsurf and Claude Desktop. They work in a plain terminal, herdr, T3 Code or Orca. Claude Code also has a plugin: `/plugin install memro --marketplace memrohq/memro`.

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

## Learn more

- [Concepts](docs/concepts.md): memory types, conflicts, superseding
- [How coordination works](docs/coordination-guarantees.md)
- [Connect several machines](docs/connect-machines.md)
- [API reference](docs/api-reference.md) · [MCP server](docs/mcp.md)
- [Benchmarks](docs/benchmarks/README.md), including the cases where Memro is slower

## Contributing

```bash
docker compose up -d db
cd server && MEMRO_TEST_DATABASE_URL=postgres://memro:memro@localhost:55432/memro go test ./...
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Issues labelled `good first issue` are kept for new contributors.

## License

Source available under [PolyForm Noncommercial 1.0.0](LICENSE): free for personal, research and other non-commercial use, including self-hosting. Commercial use runs on [Memro Cloud](https://memro.co/pricing/) or a commercial license (subal@memro.co).
