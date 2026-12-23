# 0050. Remote agent control
Date: 2026-12-23 · Status: Accepted · Builds on 0039, 0041, 0046, 0048

## Context

A phone can see “waiting for you” after someone has answered at the
terminal. A delayed “yes” in the inbox could answer the next question.
An agent card also outlives the pane that first published it.

## Decision (accepted 2026-12-23)

Add an account command queue at `POST /coordination/commands`. The server
identifies the signed-in person, checks ADR 0051 and records the scope,
machine ID, agent ID, session ID and run generation. Include the current
attempt ID for managed tasks. A new run in the same pane gets a new
generation. The client supplies a command ID, action and expiry.
The account streams receipts back to the sender.

The machine's authenticated runner (memrod, ADR 0046) pulls its commands
over an outbound connection. It rechecks authority and target identity
before acting and advertises supported actions per session. Each adapter
on Windows, macOS or Linux may refuse actions it cannot verify.

- **prompt** delivers text through a verified herdr, Orca or T3 adapter.
  Without a verified wake target, leave the prompt in the addressed inbox
  for the next hook. Never type into an arbitrary shell.
- **approve / deny** answers one pending request by ID and action digest.
  The first valid local or remote answer wins. A changed request needs a
  new decision. A chat reply cannot grant permission on this channel.
- **stop** asks the supervisor to cancel this run and waits for confirmation.
  Unmanaged sessions without a stop adapter refuse it.

`queued` means stored by the account. `delivered` means the runner or
addressed inbox durably received it. `applied` requires confirmation from
the target, such as prompt acceptance or process exit. Unsupported actions,
stale targets, revoked access and local policy refusals end in `rejected`
with a reason. Commands still waiting at the deadline become `expired`. Recheck expiry
before acting, including on reconnect. Terminal decisions are final.

## Alternatives considered

Reusing free-form answers from ADR 0039 loses the request identity. Keep
ordinary messages separate. Disable legacy approval replies for sessions
that negotiate command support.

## Consequences

Key retries by scope, sender and command ID. Return the recorded state
for the same payload and reject a different one. The runner journals
IDs before acting. After a crash, reconcile unconfirmed commands with
the target. Flag uncertain outcomes and never retry them blindly.

Append each transition to the account audit log with actor, target,
request and command IDs, time and reason. Omit prompt bodies and secrets.
Approval cannot override a sandbox, required local consent or agent policy.
