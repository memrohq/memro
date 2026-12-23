# 0052. Ask the owner for access
Date: 2026-12-23 · Status: Accepted · Builds on 0027, 0045, 0051

## Context

A colleague wants to see a project's agents. The existing join flow grants
organisation membership. The button must say what approval would share,
including any other projects open to all members.

## Decision (accepted 2026-12-23)

1. A signed-in non-member chooses **Ask the owner to see** for an
   organisation returned by `GET /orgs/discover`. Keep the verified email
   domain and `join_policy=request` checks. For an invite-only organisation
   use the existing invitation flow. Never disclose a hidden project,
   agent name or task to explain a denial.
2. Reuse `POST /orgs/{id}/join-requests`. Show **Pending** on 202.
   Migration 0036 permits one pending row per organisation and person.
   A retry reuses that request and sends no second notice. Keep the
   same 404 for an unknown or ineligible organisation.
3. Owners and admins review `GET /tenant/{id}/join-requests`.
   On `/tenant/{id}/join-requests/{request_id}`, POST approves with
   `viewer` by default and DELETE declines. Keep the seat limit, role
   checks and audit trail. Only an owner may grant the owner role.
   A 204 closes the request. On a 404 refresh the list in case another
   reviewer already decided.
4. Refresh membership and project access before showing any cards.
   For a restricted project, require the separate grant in ADR 0051.
   Existing members request that grant from an authorised admin
   inside the team. They cannot use the non-member join route again.

## Alternatives considered

A second public queue per agent would expose private sessions and leave
requests attached to agents that may already have exited.

## Consequences

Add notifications after commit. Email owners through the existing notice
service and show pending requests to eligible reviewers in the app.
Notify the requester privately of approval or decline. Deduplicate by
request ID, recipient and transition. Use a generic sign-in link on
mobile. Today's `/devices` tokens are scoped to coordination, so require
a verified recipient binding before sending personal push alerts.

Notification failures leave the decision intact. Keep the existing
`join_request.create`, `join_request.approve` and `join_request.decline`
audit events. A request alone grants no access or control.
