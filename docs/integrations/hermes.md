# Integrating Memro with Hermes Agent

[Hermes Agent](https://hermesagent.com) by Nous Research is always on and reachable from chat apps. With Memro it shares one memory with Claude Code, Codex and Cursor, and it can run them for you.

## Set up

```bash
pip install memro            # in Hermes' Python environment
hermes memory setup memro    # approve the code in your browser
```

Start a new Hermes session. Ask it something you told Claude Code last week.

Self-hosting: set `MEMRO_BASE_URL` in `~/.hermes/.env` before the setup.

## What Hermes does with it

- **Memory.** Before each turn it recalls what is relevant; after each turn it saves the exchange. Facts Hermes writes to `USER.md` become `profile` memories and `MEMORY.md` facts become `semantic` ones, marked as coming from Hermes. When Hermes edits a fact, the old one is replaced.
- **Rules.** Working in a repo, Hermes sees its `.memro/rules.md`.
- **The board.** Hermes and its subagents appear in the desktop and phone apps and in `npx memro-cli board`, subagents under their parent.
- **Files.** Hermes claims a file before `write_file` or `patch` changes it. If another agent is editing it in the same checkout, Hermes waits up to 10 seconds, then does something else first. Edits made through the terminal tool are not claimed.

Subagents and scheduled jobs read memory but don't write it.

## Share skills

When Hermes writes or improves a skill, its `SKILL.md` is saved to your Memro account. Install your skills in Claude Code, Codex and Hermes:

```bash
npx memro-cli skills              # what you have
npx memro-cli skills sync         # install or update them on this computer
npx memro-cli skills add <name>   # send a skill you wrote in Claude Code or Codex
npx memro-cli skills remove <name>
```

Sync writes to `~/.claude/skills`, `~/.agents/skills` for Codex and the `memro` category in Hermes. Review shared instructions before installing them. A connected Memro server with the skills API is required.

- Only the name, description and text travel. Scripts stay where they are, and an installed copy can't allow tools, add hooks or run a command by being loaded.
- A skill you have yourself, or changed after installing it, is never overwritten. Skills that look like they hold a secret are refused.
- Skills are yours alone until you share one: `npx memro-cli login`, then `npx memro-cli skills share <name> --reason "<why>"` in the project it is for. An agent's API key can't share. Bulk memory sharing also skips skills. A later change is yours again until you share it again.
- Teammates connected with a team key see it in `skills` and install it with `skills sync --team`.

For teams that share by topic, use `npx memro-cli skills add ./deploy --topic releases`. Repeat `--topic` for up to ten topics. Saving a skill keeps it private until you approve sharing it. Check the description and instructions in the preview before you approve. The preview and the installed file use the same line endings and display terminal controls and bidirectional formatting marks as visible codes such as `[U+202E]`.

Skills that come with Hermes aren't saved. If you turned on Hermes' approval step for skill writes, a skill you approve there is saved the next time Hermes edits it, or with `skills add`.

## Run your coding agents from chat

> Fix the login bug in shop and have Codex review it

Hermes creates the tasks on your Memro board. It tells you at your next message when an agent picked one up, opened a PR, or needs you. To hear without asking, say "tell me when something changes" or "send me a digest every morning", and Hermes sets up a scheduled job.

### Approving

Approvals are yours, so they need you signed in as yourself. In a **direct message** with Hermes:

```
/memro login you@example.com
/memro code 123456
```

Then:

```
/memro                          what is running and what waits for you
/memro approve 1a2b3c4d
/memro changes 1a2b3c4d keep the old error message
/memro answer 1a2b3c4d use the staging database
/memro logout
```

- Only the chat account that signed in can decide, and never from a group chat. The sign-in lasts 7 days.
- Hermes hands `/memro` to Memro directly. Its model has no tool to approve anything, and an agent's API key is refused by the server.
- At the computer itself, use `npx memro-cli login` and `npx memro-cli task approve`.
- The sign-in is kept in Hermes' own `.env`. An agent you let run any command on that machine could read it, as it could any other credential there.
- After Hermes restarts, send it any message before the first `/memro`: Hermes loads memory plugins with the first conversation.
