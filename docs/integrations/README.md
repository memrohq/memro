# Memro AI Agent Integrations

Choose the tools that should use Memro. For installation and updates, see the [quickstart](../quickstart.md).

## Supported Integrations

- [Claude Code Integration Guide](claude-code.md): Complete setup and session verification lifecycle for Anthropic's Claude Code CLI.
- [Cursor Integration Guide](cursor.md): Configuration and verification steps for Cursor Composer and Chat.
- [OpenAI Codex Integration Guide](codex.md): Setup and verification steps for OpenAI Codex CLI and agents.
- [GitHub Copilot Integration Guide](github-copilot.md): MCP config, instruction files and verification steps for Copilot in VS Code.
- [Hermes Agent Integration Guide](hermes.md): One-step setup, shared memory, and running your coding agents from chat.

## One-Command Setup

The easiest way to connect all your installed AI developer tools is via the official Memro CLI:

```bash
# Choose tools and storage
npx memro-cli@latest connect

# Or project-scoped configuration in the current repository
npx memro-cli@latest connect --project
```

---

Repository: [github.com/memrohq/memro](https://github.com/memrohq/memro) · Documentation: [https://memro.co](https://memro.co)
License: Source available under [PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0). Free for non-commercial use; commercial use through Memro Cloud or a commercial license.
