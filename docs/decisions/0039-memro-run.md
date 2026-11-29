# ADR 0039: `memro run`, a supervisor for the agents people already use

Status: Proposed (2026-11-29)

## Context
Coordination runs through each tool's hooks. Hooks can only see what a tool
chooses to report, they let an edit through when they fail, and they can't
answer a permission prompt from somewhere else: a waiting agent waits until the
user is back at its terminal. Phase 4 of the coordination plan (approvals from
the phone, launch and steer) needs Memro to own the agent's process.

A runtime with its own agent loop would compete with Claude Code, Codex, Orca,
T3 Code and herdr, and make people switch agents. Owning the process of the
agent they already use is enough.

## Decision
`npx memro-cli run <claude|codex> "<task>"` (or `memrod run …`) starts the user's own agent CLI on
the task in its headless control mode, in a new git worktree
(`~/.memro/worktrees/<repo>-<slug>`, branch `memro/<slug>`; `--here` uses the
current checkout). Memro has no agent loop of its own.

- **Claude Code:** `claude -p` with stream-json in and out and
  `--permission-prompt-tool stdio`; prompts arrive as `can_use_tool` control
  requests. In its own worktree it runs with `acceptEdits`; with `--here`, every
  edit asks.
- **Codex:** `codex app-server` (JSON-RPC); command, file-change and MCP
  approvals arrive as requests, with `approvalPolicy: on-request` and a
  `workspace-write` sandbox (`read-only` with `--here`).
- **Approvals:** a prompt sets the agent's status to `waiting for you · <repo> —
  Approve: <what>`, which already pushes to the phone (ADR 0019 §10), and stands
  in as the session's task so the hook's own waiting status says the same.
  The answer is the first of: a Memro message to the agent (the app's message
  box, the desktop, `memro send`) or the terminal. "yes" allows, "no" denies,
  anything else denies and goes to the agent as the user's instruction.
  Prompts are answered one at a time. Memro's own MCP tools are allowed without
  asking.
- **Everything else is the hooks':** they run inside the agent as in any window,
  so file claims, status, messages and handoff notes need nothing new, and no
  server or app change was needed.
- Codex requests the apps can't answer yet (extra sandbox permissions,
  questions for the user) are refused.
- **Written in Go** (`memrod/`, standard library only), not in the Node CLI:
  it supervises long-running processes, and it becomes the per-machine daemon
  that starts agents from the phone (Phase 4) and later takes over the local
  coordinator (ADR 0038). One binary needs no Node, which neither Claude
  Code's native install nor Codex guarantees. Each release attaches
  `memrod-{darwin,linux}-{arm64,amd64}` with a `.sha256`; `memro-cli run` uses
  `$MEMROD_BIN`, else `memrod` on PATH, else downloads the latest release's
  binary once, checks it, and keeps it in `~/.memro/bin`. `go install
  github.com/memrohq/memro/memrod@latest` works too.

## Questions and activity (amendment, 2026-11-29)
- **Questions:** a turn whose last line ends with "?" no longer ends the run.
  The agent shows as `waiting for you · <repo> — Question: <text>`, and the
  first reply (apps, `memro send`, terminal) goes back to it as its next
  message. shortcut: a question asked in passing, with the turn ending on
  other text, still ends the run.
- **Who may answer:** only a person signed in to the apps (the server marks
  their messages `from_person`, migration 0046) or the run's own terminal. A
  message sent with an agent's key, the CLI's `memro send` included, is left
  for the hook as an ordinary message: otherwise an agent, perhaps a
  prompt-injected one, could approve another agent's commands. The desktop
  app uses an agent's key, so it shows prompts but can't answer them until it
  has its own sign-in.
- **Status kept alive:** the server keeps a status at most 2 h, so `memrod`
  renews it every 10 minutes while the run lives.
- **Activity, opt-in:** Memro so far promised to carry no transcripts. A user
  running agents from the phone needs to see what an agent is doing and why it
  stopped, so an account can turn on "Share agent activity" (`PUT
  /coordination/settings`, off by default). Then `memrod` sends the agent's
  steps (tool and target, e.g. "Bash npm test") and its messages; never
  command output or file contents. The server refuses activity while sharing
  is off, checked in the insert's transaction; rows are deleted after 24 h
  (migration 0045), and turning sharing off deletes them at once. The promise
  becomes: no transcripts unless you turn on activity sharing, and then only
  agents' steps and messages, kept a day. The website and privacy policy must
  say so before this ships.

## Measured (2026-11-29, this Mac, Memro Cloud)
First with a Node version, then again with `memrod`: Claude Code and Codex both
ran, answered from a Memro message, and cleared their status at the end.
- Claude Code (Haiku): a `curl` prompt showed on the CLI board and the iPhone
  app as waiting for you with its command; a "yes" message ran it, and "no,
  instead write … into page.html" made the agent do that instead.
- Codex: a prompt for Memro's MCP tool was answered from a message; its
  sandbox blocked `curl`'s network without asking (pass
  `-- -c sandbox_workspace_write.network_access=true` to allow it).

## Consequences
- Agents started with `memro run` can be unblocked from the phone; agents
  started by hand still only report status.
- Answers travel as messages, so an approval takes up to one poll (2 s) plus
  the app's refresh.
- The apps answer with the same messages: Approve and Deny on the agent's card
  (iPhone and Mac) and in the Mac notification, which also takes a typed
  instruction. iPhone lock-screen actions wait for push (Firebase and APNs).
- Each CLI's headless protocol can change between versions; CI drives both
  through fakes of each protocol, and only a live run checks the real CLIs.
- Until a release carries the binaries, `memro run` needs `memrod` built or
  installed with Go.
