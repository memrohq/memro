# 0051. Roles for agent control
Date: 2026-12-23 · Status: Accepted · Builds on 0045, 0050

## Context

Migration 0035 defines organisation roles. Migration 0053 adds `member`,
team keys and project sharing. It does not create project roles.
Today `permissions.go` grants `coord.view` to viewers and `coord.claim`
and `coord.task` to members. A claim or task assignment gives no evidence
that a person may answer another developer's permission prompt.

## Decision (accepted 2026-12-23)

Extend the permission table in `server/internal/api/permissions.go` with
separate prompt, decision and stop permissions. Resolve the person behind
the session on the server. “Own” means the person who started the agent,
even when a different person owns the organisation.

| Effective role | View | Prompt | Approve or deny | Stop |
|---|---|---|---|---|
| Viewer | Shared cards | No | No | No |
| Member | Shared cards | Own | Own | Own |
| Admin | Shared cards | Own and managed | Own and delegated | Own and managed |
| Owner | Shared cards | Own and managed | Own and delegated | Own and managed |
| Billing | No | No | No | No |

All columns are limited to the selected team and authorised project
(ADR 0053). A project role can narrow the organisation role.
Use the intersection of permissions. Restricted projects require an
explicit grant. A project grant cannot promote a viewer. Personal agents
remain under their person's control, outside the team table.

Team operators may prompt or stop a teammate's run only if its starter
opted into team control at launch. This makes the run managed within
that project. An operator may approve or deny a teammate's request
only if the run owner also named them as a delegate for that specific run.
Revocation invalidates pending commands before execution.

## Alternatives considered

Giving every admin control of every visible terminal would let an
organisation role exercise a developer's local credentials.

## Consequences

Mobile, web and desktop use the same server checks and runner capabilities.
A push opens the live request after sign-in. Show the machine, project and
exact action before confirmation. A device token, an agent key and
`memro send` cannot authorise commands. Treat peer messages as attributed
context, never as a way to start a new turn or answer an approval.
Recheck membership at dispatch without relying on the ordinary membership
cache. Record refusals too.

## S1 server implementation

The command queue is scoped to the caller's account or team. The session
creates commands only after the current run identity, generation, machine,
owner, team-control opt-in, project sharing and per-run approval delegation
have been checked. The runner polls only for the machine registered to its
agent identity. Use one API key per machine; that bearer key is also the
runner's HMAC-SHA256 key and is never persisted in the command queue or audit
log. The receipt route accepts the runner protocol's `applied` or `rejected`
status and makes repeated receipts idempotent. Audit transition metadata
contains command and target IDs, action, machine, status and reason, never
prompt text or secrets.
