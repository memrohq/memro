# Memro wake for Antigravity

Lets `npx memro-cli send <antigravity-agent> "…"` wake an **idle** Antigravity
agent, the way Memro wakes Codex and Claude Code in terminals.

1. `memro send` sees the target is an idle Antigravity agent on this machine and
   writes a wake file in `~/.memro/wake/antigravity/` naming the agent's folder.
2. The Antigravity window that has that folder open sends its agent one fixed
   line ("You have a new Memro message…") with Antigravity's
   `antigravity.sendPromptToAgentPanel` command.
3. The agent's Memro hook delivers the message itself as a system note.

Safety: only a file written by your own account triggers a wake (there is no URL
handler, which any web page could open), only the fixed line is ever sent as a
prompt, wakes older than 10 minutes are dropped, and each window only acts on
its own folders. The outcome of the last wake is in `~/.memro/wake/antigravity/.last`.

## Install

Until `memro connect` installs it, package the two files as a `.vsix` and run:

```bash
"/Applications/Antigravity IDE.app/Contents/Resources/app/bin/antigravity-ide" --install-extension memro-antigravity-wake.vsix
```

Then reload the Antigravity window once (Cmd+Shift+P → Developer: Reload Window).
