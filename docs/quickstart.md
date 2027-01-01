# Quickstart

> Also on memro.co: [memro.co/docs/quickstart.html](https://memro.co/docs/quickstart.html)

## Connect your coding tools

Install Node.js 18 or newer with npm. In PowerShell, Command Prompt, or a
macOS or Linux terminal, run this once on each computer.

```sh
npx memro-cli@latest connect
```

Choose where to keep your memory, then select the tools you use.

- **Quick start on this computer** sets up local memory, keyword search and coordination across projects. No account or model download is required.
- **Only on this computer** lets you customize storage, search and project scope. Check the provider disclosure before selecting a hosted embedding service.
- **Memro Cloud** connects multiple computers or teammates. Sign in through your browser and check that the approval code matches your terminal. Connecting an existing offline profile with memory enabled can move its saved memories to your account.

Restart the selected tools. If you installed Codex hooks, open `/hooks` and
approve Memro. Run `npx memro-cli@latest doctor` to check the setup.

## Update Memro

An unversioned npx command can reuse a previously installed CLI.
Use `@latest` to request the current npm release. You can update without
repeating setup or changing your tool selection.

**If you use npx**, run the latest CLI to check your installation and refresh
older installed hooks when automatic hook updates are enabled.

```sh
npx memro-cli@latest doctor
```

**If you installed Memro globally**, update the installed command and check it.

```sh
npm install -g memro-cli@latest
memro doctor
```

Restart the connected tools after a hook update. Run `npx memro-cli@latest machines`
to see the versions reported by connected agents. An idle session may still
show its previous version until it reports again. Use `npm view memro-cli version`
to check the published version. Running through npx leaves a global install unchanged.

## Work with agents

Run `npx memro-cli@latest agents` to find a session ID. Use
`npx memro-cli@latest send <session-id> "Please review the current changes"`
with the ID shown. Herdr, Orca and T3 Code can wake a verified idle session.
If Memro cannot identify the target, it queues the message for the next hook.

For a session that can receive new turns in a regular terminal, start Codex
or Claude Code with Memro in a Git repository. This example uses the current
checkout and requires a connected account.

```sh
npx memro-cli@latest run codex "Review the current changes" --here --listen
```

Use `claude` in place of `codex` for Claude Code. Leave the terminal open.
After the task finishes, a message to the printed session ID starts the next
turn. Press Ctrl+C to stop listening.

## Other setup options

| Goal | Command |
|---|---|
| Configure local memory for specific tools | `npx memro-cli@latest connect --offline --client cursor,claude-code` |
| Inspect configured tools | `npx memro-cli@latest status` |
| Use a self-hosted server | `npx memro-cli@latest connect --api http://localhost:8081` |
| Remove the integration and local key | `npx memro-cli@latest disconnect` |

For manual configuration, see [MCP server](mcp.md).

## Use Memro from code (5 minutes)

### 1. Get an API key

For a separate SDK key, open [app.memro.co](https://app.memro.co) → **API keys** → **New key**.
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
