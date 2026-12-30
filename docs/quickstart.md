# Quickstart

> Also on memro.co: [memro.co/docs/quickstart.html](https://memro.co/docs/quickstart.html)

## Give your coding tools a memory (1 minute)

```bash
npx memro-cli connect
```

This opens the dashboard so you can sign in with your email, asks you to
confirm the code shown in your terminal, then adds Memro to every supported
tool it finds on your machine: Claude Code, Codex, Cursor, Antigravity,
OpenCode, Gemini CLI, VS Code, Windsurf and Claude Desktop. Restart the tool
(or run `/mcp` in Claude Code) and ask it to remember something:

> Remember that our API uses snake_case JSON and that deploys go out on Tuesdays.

In a later session, ask *"How do we name JSON fields?"*. The tool calls
Memro's `recall` and answers from memory.

| Command | |
|---|---|
| `npx memro-cli connect --client cursor,claude-code` | Only these tools |
| `npx memro-cli status` | Show the account and which tools are configured |
| `npx memro-cli disconnect` | Remove Memro from your tools and delete the local key |
| `npx memro-cli connect --api http://localhost:8081` | Use a self-hosted server |

Setting a tool up by hand instead? See [MCP server](mcp.md).

## Try it without an account

```bash
npx memro-cli connect --offline
```

This adds only the hooks, pointed at a coordinator on this machine. With no
account and nothing sent anywhere, agents on this machine see each other
(`npx memro-cli agents`), the second agent to edit a file in the same checkout
is told who holds it, and `npx memro-cli send <agent> "…"` messages work.
`npx memro-cli remember "<fact>"` keeps a fact on this machine,
`npx memro-cli recall <query>` finds it, and an agent sees the facts about a
file the first time it edits it. Other machines and teammates need an account:
run `npx memro-cli connect` when you want them. It signs you in, moves what this
machine remembered into your account (keeping each fact's project and date),
and starts syncing this machine's agents.

## Use Memro from code (5 minutes)

### 1. Get an API key

Run `npx memro-cli connect` (the key is saved in `~/.memro/credentials.json`), or
open [app.memro.co](https://app.memro.co) → **API keys** → **New key**.
Keys look like `memro_sk_…` and are shown once.

```bash
export MEMRO_API_KEY=memro_sk_...
```

### 2. Install an SDK

```bash
pip install memro          # Python 3.8+
npm install @memro/sdk     # Node.js 18+, Deno, Bun, browsers
go get github.com/memrohq/memro/sdk/go
```

### 3. Remember and recall

**Python**

```python
from memro import Agent

agent = Agent.from_env()  # reads MEMRO_API_KEY

agent.remember("Ana leads the platform team and prefers short answers", type="profile")
agent.remember("The billing service was rewritten in Go in March 2026", type="semantic")

for r in agent.recall("who leads platform?"):
    print(f"{r.score:.2f}  {r.content}")
```

**TypeScript**

```ts
import { Agent } from '@memro/sdk';

const agent = await Agent.fromEnv();
await agent.remember('Ana leads the platform team and prefers short answers', { type: 'profile' });
const results = await agent.recall('who leads platform?');
```

**Go**

```go
agent, err := memro.AgentFromAPIKey(ctx, os.Getenv("MEMRO_API_KEY"), nil)
_, err = agent.Remember(ctx, "Ana leads the platform team", &memro.RememberOptions{Type: memro.MemoryTypeProfile})
results, err := agent.Recall(ctx, "who leads platform?", nil)
```

**curl**

```bash
curl -s https://api.memro.co/memory \
  -H "Authorization: Bearer $MEMRO_API_KEY" -H "Content-Type: application/json" \
  -d '{"content": "Ana leads the platform team", "memory_type": "profile"}'

curl -s "https://api.memro.co/search?query=who+leads+platform" \
  -H "Authorization: Bearer $MEMRO_API_KEY"
```

### 4. Put memory in the prompt

The usual loop: recall before calling the model, remember what was learned after.

```python
context = "\n".join(f"- {r.content}" for r in agent.recall(user_message, limit=5))
reply = llm(system=f"Relevant memory:\n{context}", user=user_message)
agent.remember(f"User asked: {user_message}", type="episodic")
```

You're set up. ★ [Star memrohq/memro on GitHub](https://github.com/memrohq/memro) to follow releases; it also helps other developers find it.

Next: [Concepts](concepts.md) · [API reference](api-reference.md) · [MCP server](mcp.md)
