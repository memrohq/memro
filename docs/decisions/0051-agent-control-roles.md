# 0051. Roles for agent control
Date: 2026-12-23 · Status: Proposed · Builds on 0045, 0050

## Context

Migration 0035 defines organisation roles. Migration 0053 adds `member`,
team keys and project sharing. It does not create project roles.
Today `permissions.go` grants `coord.view` to viewers and `coord.claim`
and `coord.task` to members. A claim or task assignment gives no evidence
that a person may answer another developer's permission prompt.

## Decision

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
(ADR 0053). A proposed project role can narrow the organisation role.
Use the intersection of permissions. Restricted projects require an
explicit grant. A project grant cannot promote a viewer. Personal agents
remain under their person's control, outside the team table.

A run is managed only if its starter opts into team control at launch.
Operators may prompt or stop it only within that project.
To answer a teammate's approval request, an admin or owner also needs
the run owner's explicit delegation for that run. Revocation invalidates
pending commands before execution.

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
