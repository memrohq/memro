# Memro for Hermes Agent

One memory shared with Claude Code, Codex and Cursor, and a way to run them from chat.

```bash
hermes plugins install memro
hermes memory setup memro    # approve the code in your browser
```

This folder is what Hermes' plugin catalog installs. The code is the [`memro`](https://pypi.org/project/memro/) package on PyPI (`memro.integrations.hermes`). See the [guide](../../docs/integrations/hermes.md).

**What leaves your machine:** completed turns (up to 1,500 characters of each side), facts Hermes saves, messages to other agents, tasks, the text of skills Hermes writes, the names of files being edited, and what subagents are working on go to your Memro account (api.memro.co, or your own server with `MEMRO_BASE_URL`). Other project files and skill scripts stay on your computer.
