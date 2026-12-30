# Memro MCP Server

Verified memory infrastructure for AI agents. Gives any Model Context Protocol (MCP) compatible AI tool (Claude Code, Cursor, Codex, Zed, Claude Desktop) persistent memory across sessions.

## Install

```bash
# PyPI (once published via CI):
pip install memro-mcp

# Or install from source:
pip install .
```

## Quick Example (MCP Config)

Add to your MCP client config (e.g., `~/.claude/claude_desktop_config.json` or `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "memro": {
      "command": "memro-mcp",
      "env": {
        "MEMRO_API_KEY": "memro_sk_..."
      }
    }
  }
}
```

Or connect with a single command via the CLI:
```bash
npx memro-cli connect
```

## Available MCP Tools

Once connected, agents have direct access to:

| Tool | Description |
|------|-------------|
| `remember` | Store a new memory (`semantic`, `episodic`, `procedural`, or `profile`) |
| `recall` | Hybrid semantic + keyword retrieval across stored memories |
| `get_recent_memories` | Retrieve recent memories chronologically |
| `delete_memory` | Delete a specific memory by ID |
| `export_memories` | Export agent memory state |
| `search_temporal` | Query memories with explicit time-range weighting |

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `MEMRO_API_KEY` | — | Memro API key (`memro_sk_...`) |
| `MEMRO_BASE_URL` | `http://localhost:8081` | Memro backend URL (default for local self-hosting) |
| `MEMRO_AGENT_ID` | auto | Sovereign agent Ed25519 public key |
| `MEMRO_PRIVATE_KEY` | auto | Sovereign agent Ed25519 private key |
| `MCP_TRANSPORT` | `stdio` | `stdio` for local CLI tools, or `sse` for HTTP SSE transport |
| `MCP_LOG_LEVEL` | `INFO` | Logging level (`DEBUG`, `INFO`, `WARNING`, `ERROR`) |
| `MEMRO_MCP_TOOLS` | all tools | Comma-separated tools or profiles to list: `lite` (`recall,remember,update_memory`), `developer` (lite plus claims, handoffs, active work and intents) or `full`. Choose a profile with `?tools=` in the MCP URL. New hosted CLI connections use `developer` for coding tools and `lite` for Claude Desktop. See [session measurements](#tool-profile-cost) |

---

Repository: [github.com/memrohq/memro](https://github.com/memrohq/memro) · Documentation: [https://memro.co](https://memro.co)
License: Source available under [PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0). Free for non-commercial use; commercial use through Memro Cloud or a commercial license.

## Tool profile cost

On 2026-12-30 we replayed one task with three model inputs. A user asks how
prices are stored and requests a rounding rule. The agent calls `recall`,
then `remember`, then receives the save receipt. Each input contains the
same instructions and conversation so far, plus the actual tool definitions
for that connection. Only the profile changes.

| Profile | Tools | Definitions alone | First input | After recall | After save | Total input tokens |
|---|---:|---:|---:|---:|---:|---:|
| lite | 3 | 639 | 846 | 890 | 944 | 2680 |
| developer | 10 | 1373 | 1581 | 1625 | 1679 | 4885 |
| full | 26 | 2806 | 3013 | 3057 | 3111 | 9181 |

Run `uv run --frozen --with tiktoken python bench_profile_tokens.py` from
`mcp/`. It counts compact JSON with the o200k_base tokenizer and a fixed
conversation. These are local input counts. Actual billing depends on the
provider, prompt caching, serialization and model output.

New hosted coding clients retain `developer` so they can check active work, claim
files and hand them off. New hosted Claude Desktop connections start with `lite`.
Offline clients with working file hooks start with local Lite, which lists
only recall and remember.
The three hosted profiles include recall, remember and update_memory. Only request `claim_task` or `pre_action_check` when
the connection lists those tools. Add `--tools full` for the complete set.
