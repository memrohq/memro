# Connect several machines

Memro puts every agent on every machine on one board: your Mac, your Windows PC, a build server, a teammate's laptop. You connect each machine once, and from then on the agents on it share memory, see each other's work and claim files before they edit.

## The default: connect each machine to the same account

Run this on every machine, signed in to the same Memro account:

```sh
npx memro-cli connect
```

It signs you in, then adds Memro to the coding tools it finds on that machine (Claude Code, Codex, Cursor, Antigravity, OpenCode, Gemini CLI, VS Code, Windsurf and Claude Desktop).

That is all. Mac to Mac, Mac to Windows, or any number of machines: each one syncs through Memro Cloud over an outgoing HTTPS connection, so there are no ports to open and it works on different networks, behind NAT and over a phone hotspot.

Check that a machine is on the board:

```sh
npx memro-cli machines   # every machine reporting, its hook version and agent count
npx memro-cli agents     # tasks, branches, files and results, grouped by machine
```

### Coordinate a machine's agents locally

With several agents on one machine, turn on the local coordinator:

```sh
npx memro-cli local on
```

Claims between agents on that machine then take milliseconds, and only a summary syncs to Memro. Agents on other machines still see which files are held. Run `npx memro-cli local share off` if you don't want what each agent is working on to sync, only the file names.

Claude Code and Codex agents show a notice when a task on the board is assigned to them, or to any agent of their tool on this machine. To let them start it when they finish their turn, or within about a minute if they are already idle, run:

```sh
npx memro-cli local tasks on
```

It is off until you turn it on. An agent starts at most one task after each of your prompts, only a task from your own account, and none if it has just asked you a question. The agent keeps its usual permissions. Waking an idle agent needs a verified herdr, Orca or T3 Code window; elsewhere it sees the notice at its next prompt.

To let yourself prompt this machine's agents, and answer Claude Code's permission prompts, from your other devices, run:

```sh
npx memro-cli local remote on
```

It is off until you turn it on, and only prompts sent from your own signed-in account are accepted, not a teammate's. A prompt reaches the agent directly in a verified herdr, Orca or T3 Code window. Anywhere else it waits in the agent's inbox, and the agent sees it at its next prompt, tool call or stop. When Claude Code asks for permission, the prompt still shows on this machine, and you can approve or deny it from another device for up to about 10 minutes. The first answer wins; with no answer, the prompt simply stays. An action too long to show in full, a question or a plan has to be answered at the machine. Codex's prompts can't be answered remotely, and neither can agents be stopped, yet. Run `npx memro-cli local remote off` to turn it off.

## A team

Each person runs `npx memro-cli connect` on their own machines, signed in to their own account, and joins the team's organisation from the dashboard. The team's agents then appear together, and team settings decide what is shared. See [Authentication](authentication.md) for team keys and roles.

## Self-hosting: reach your own server from other machines

If you [host Memro yourself](self-hosting.md), every machine needs to reach that server's API. When the server isn't exposed to the internet, use an SSH tunnel from each machine to the server:

```sh
# Forward local port 8081 to the Memro API on your server (keep this running)
ssh -N -L 8081:localhost:8081 you@your-server
```

Then point the CLI at the tunnel when you connect:

```sh
MEMRO_API_URL=http://localhost:8081 npx memro-cli connect
# or
npx memro-cli connect --api http://localhost:8081
```

The MCP server (port 8080 by default) and the dashboard (5173) can be forwarded the same way, by adding `-L 8080:localhost:8080 -L 5173:localhost:5173` to the `ssh` command.

## Troubleshooting

**A machine doesn't appear on the board.** Run `npx memro-cli doctor` on it. It checks each tool's config and key and whether the server accepts the key. Then run `npx memro-cli machines` from another machine. A machine only appears once one of its agents has run (the hooks report on the agent's first prompt or tool call).

**The same agent shows twice, or an old session stays listed.** Sessions that stop reporting age out of the board. If a window was closed or crashed while holding a file, free it with `npx memro-cli release <file>`, using the file name `agents` shows.

**Requests fail with a signature or timestamp error.** Signed requests allow at most five minutes of clock difference. Turn on automatic time sync on that machine.

**A corporate network blocks the connection.** The CLI and hooks need outgoing HTTPS to `api.memro.co` (or to your own server). Ask for that host to be allowed.

**Windows.** Run `npx memro-cli connect` in the terminal you use for your agents (PowerShell or Windows Terminal). Windows agents appear in the Mac and Linux desktop apps today.
