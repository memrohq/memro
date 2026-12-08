# 0041. Structured, local-first agent status and retained board history
Date: 2026-12-07 · Status: Proposed

## Context

The agent board used a free-text lease intent. Clients decoded that text
differently, task labels went stale, local coordinator releases erased finished
cards, and a herdr pane identifier could be inherited by child agents. These
failures made the board unreliable across terminals and tools.

## Decision

Keep the existing lease intent as a legacy label and store a versioned JSON
`status` object on every `agents/<session>` lease. The v1 fields cover lifecycle
state, timestamps, tool and machine, generic workspace adapter data, task and
current step, results, summary, conflicts, and content-free changed line ranges.
Clients read the structured object first and keep the legacy parser as fallback.

The local coordinator uses tool activity and process liveness to detect dead
working agents. It retains terminal cards for seven days and syncs them as
history records. Status refreshes travel over UTF-8 JSON. With `share_intents`
off, status sync contains lifecycle state only; paths, commands and summaries
stay on the machine.

Workspace identity is adapter-neutral: `herdr`, `orca`, `t3`, `terminal`,
`vscode`, or `unknown`, with an id and a verification flag. Wake actions require
a verified session match; without one, the message stays in the inbox for the
next prompt or stop event.

## Alternatives considered

- Continue parsing the legacy status string: rejected because delimiters and
  tags are not a stable data format.
- Keep finished cards only in the desktop client: rejected because a client
  restart or another device would lose history.
- Treat a pane id or terminal environment variable as proof of session
  identity: rejected because child processes inherit those values.

## Consequences

Older clients continue to read `reason`; new clients use `status`. Server
migrations add JSONB status and deduplicated lifecycle notices. Local history is
bounded to seven days. A workspace without verified session identity supports
status and inbox delivery but does not expose wake actions.
