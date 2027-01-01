# 0043. Agent activity from every hooked agent, not only `memro run`
Date: 2026-12-10 · Status: Accepted

## Context

The phone and desktop apps should work as a companion: show what an agent is
doing and let the user steer it, wherever the agent runs (any terminal, Orca,
T3 Code, Herdr) and on macOS, Linux and Windows. Activity sharing (ADR 0039)
only covered agents started with `memro run`, so most agents, ordinary Claude
Code and Codex windows, showed one status line ("Now: …") and nothing else.

The hooks already run in every one of those places, on every prompt, tool call
and stop, and the server already stores activity per account with the 0039
privacy rules.

## Decision

When the account shares activity, the CLI hook sends:

- `prompt`: what the user typed (pasted blocks, system reminders and task
  notices removed), on UserPromptSubmit from a human.
- `step`: the one-line step it already computes ("Editing src/x.ts",
  "Running npm test"), on PostToolUse, once per new step.
- `message`: the agent's last reply, on Stop.

Text goes through the hook's secret redaction and is cut to 2,000 characters.
The server accepts the new `prompt` kind. A 403 (sharing off) pauses sending
for 10 minutes for the whole account, so hooks don't call on every event; a
network failure never pauses it and never blocks an edit.

Prompting from the apps is unchanged: messages wait in the agent's inbox and
are delivered at its next prompt or stop (the Stop hook continues the agent
with them), or at once for idle agents in Herdr, T3 Code, Orca or `memro run`.

## Alternatives considered

- Sending tool output or file contents: more detail, but it breaks the 0039
  rule that shared activity never includes command output or file contents.
- Asking the server whether sharing is on before each post: one more request
  on every hook event; the 403 pause gives the same result.

## Consequences

Every hooked agent gets the same live view as `memro run` agents, on every OS
and in every orchestrator. Older servers reject `prompt` lines (400); those
lines are lost there, other kinds still work. Waking an agent that sits idle in
a plain terminal still needs `memro run` or an orchestrator API; that is the
next step.

## Update 2026-12-16: every tool call, and the inbox on its own

- Claude Code's PostToolUse hook is registered for every tool (no matcher), so
  reads, searches, web fetches, subagents and MCP calls each become one step
  line ("Reading README.md", "Searching inbox in src", "Using memro: recall").
  Steps are still one line of what was called, never its output. Each step is
  shared; comparing with the status's `now` (already set by PreToolUse) had
  dropped almost all of them.
- The hook reads the session's inbox with
  `/coordination/active?resource=inbox/<session>` as well as the full list. A
  busy account's full list reached 8 MB and missed the 800 ms timeout, so
  messages from the apps were never delivered and nothing said so.
- Messages the person sends from the apps are labelled as theirs, and the hook
  adds them to the agent's activity as `prompt` lines when it hands them over;
  the desktop shows a sent message as waiting until then.

## Update 2027-01-02 — full replies in agent details (#870)

The board keeps the short status summary. Agent details use the latest
`kind: "message"` entry's `text` from `GET /coordination/activity?session=…`.
The hook preserves Markdown, redacts common credentials and caps each reply
at 20,000 Unicode code points including the visible `…truncated` suffix when
needed. The API applies the same message limit. Prompt and step limits stay
unchanged.

Full replies can include sensitive text quoted by the agent. Before uploading
a message the hook checks the account or team's current activity setting.
Only an explicit `share_activity: true` permits the upload. A failed check skips
that batch. The server checks again in the insert transaction. Offline mode
and the machine's local sharing opt-out skip activity requests altogether.
The existing 24-hour view and deletion on opt-out apply to replies.
