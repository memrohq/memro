# ADR 0042: Slack and Telegram bot delivery

Status: Proposed (2026-12-07)

## Decision

Run the Slack and Telegram webhook adapters as a small service in `memro-cloud`,
with the existing Memro server remaining the authority for linked identities,
tenant scoping, coordination, approvals, inbox messages, and memories. Do not
put third-party webhook credentials or chat protocol handlers in the core
server.

The hosted service owns one Slack app and one Telegram bot. Slack workspaces
install the app through OAuth; Telegram users start the bot and link their
chat identity from Memro using a short-lived one-time code. The service stores
provider credentials encrypted with the same managed secret-encryption key
used by other hosted integrations. A self-hosted server can use the feature
only when an operator configures an equivalent bot service and its secrets;
the Memro Cloud bot never accepts a self-hosted API key in chat.

Every chat identity is linked to one signed-in Memro user. Webhook handlers
verify Slack request signatures or Telegram's webhook secret before parsing
events. The service resolves every action through the linked user's own
Memro session and tenant. It never authorizes an action with a chat-supplied
agent ID or API key. Approval callbacks carry an opaque, expiring reference;
the server checks that the linked user owns the waiting run and records the
answer as a person action. The service renders messages sent by agents as
agent messages, never as the linked user's words.

## Context

The core server already owns coordination state, `memro run` approval inboxes,
and signed-in session authorization. It also supports self-hosting. Slack and
Telegram require public HTTPS webhook endpoints, provider-level credentials,
and independent signature verification. Hosting those adapters in Memro
Cloud keeps global provider secrets out of ordinary self-hosted deployments
and avoids making core server startup depend on either chat platform.

## Consequences

- The bot service is an adapter, not a second authorization or memory system.
- Linking and user preferences require authenticated Memro server endpoints;
  unlinking revokes the link and outstanding callback references.
- Cloud users get a managed bot. Self-hosters must operate a compatible
  adapter and configure their own provider credentials.
- Fake provider APIs can exercise the full webhook and callback flow without
  creating real Slack or Telegram applications.
