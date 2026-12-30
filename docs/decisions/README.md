# Decision log

Short records of the significant technical and product decisions behind
Memro: what we chose, the alternatives, and why. Add a new numbered file for
each decision; don't rewrite old ones — supersede them with a new record.

| # | Decision | Date | Status |
|---|---|---|---|
| [0001](0001-go-backend.md) | Rewrite the backend in Go | 2026-10-18 | Accepted |
| [0002](0002-postgres-pgvector-only.md) | Postgres + pgvector only (no Qdrant, no graph DB) | 2026-10-18 | Accepted |
| [0003](0003-monorepo-and-private-cloud.md) | Public monorepo + private memro-cloud | 2026-10-18 | Accepted |
| [0004](0004-polyform-noncommercial.md) | License: PolyForm Noncommercial 1.0.0 | 2026-10-19 | Accepted |
| [0005](0005-request-signing.md) | Request signing v1/v2 and key formats | 2026-10-18 | Accepted |
| [0006](0006-api-keys-and-device-login.md) | API keys and device-code login for `memro connect` | 2026-10-19 | Accepted |
| [0007](0007-no-private-keys-in-the-browser.md) | No private keys in the browser; one credential per surface | 2026-10-19 | Accepted |
| [0008](0008-security-review-fixes.md) | Per-agent webhooks, credentialed MCP connections, real client IPs | 2026-10-19 | Accepted |
| [0009](0009-sdk-v0-2-and-deletion.md) | SDK 0.2: one API across languages, v2 signing, Memro Cloud by default | 2026-10-19 | Accepted |
| [0010](0010-connector-hardening.md) | Connector hardening: untrusted memory content, working claims, safer config writes | 2026-10-19 | Accepted |
| [0011](0011-slack-and-github-connectors.md) | Slack and GitHub connectors | 2026-10-20 | Accepted |
| [0012](0012-identity-accounts-and-spaces.md) | Users, agents, accounts and Spaces; API keys cannot delete agents; platform admins | 2026-10-20 | Accepted |
| [0013](0013-agent-keys-claims-and-expiry.md) | Agent identity separate from its keys; claiming and expiry | 2026-10-21 | Accepted (steps 1 and 4 built) |
| [0014](0014-declarative-connector-engine.md) | Declarative Connector Engine (DCE) | 2026-10-21 | Accepted |
| [0015](0015-verified-code-memory.md) | Verified memory for coding agents: anchors, validity and provenance | 2026-10-21 | Proposed |
| [0016](0016-metrics-token-protection.md) | Metrics endpoint token protection (`METRICS_TOKEN`) | 2026-10-22 | Accepted |
| [0017](0017-webhook-replay-protection.md) | Webhook replay protection for GitHub, Linear and Sentry | 2026-10-22 | Accepted |
| [0018](0018-tenant-agent-scoping-audit.md) | Tenant and agent scoping audit & cross-agent isolation | 2026-10-22 | Accepted |
| [0019](0019-server-side-coordination.md) | Server-side multi-agent coordination leases and intents | 2026-10-22 | Accepted |
| [0020](0020-batch-memory-ingest.md) | Batch memory ingest endpoint (`POST /memories/batch`) | 2026-10-23 | Accepted |
| [0021](0021-temporal-ordering-and-contradiction-resolution.md) | Temporal ordering and contradiction resolution in search | 2026-10-23 | Accepted |
| [0022](0022-session-diverse-search-for-aggregate-questions.md) | Session-diverse search for aggregate questions (off by default) | 2026-10-23 | Accepted |
| [0023](0023-graph-edges-and-search-expansion.md) | Graph edge semantics, save-time edges, and optional graph expansion in search | 2026-10-24 | Proposed |
| [0024](0024-cloudflare-embedding-evaluation.md) | Cloudflare credits for embedding-model evaluation (benchmark only) | 2026-10-23 | Accepted |
| [0025](0025-tenant-keys-and-end-users.md) | Tenant keys and end users for B2B customers | 2026-11-13 | Accepted |
| [0026](0026-organisation-accounts-and-member-usage.md) | Organisation accounts and usage per end user | 2026-11-14 | Accepted |
| [0027](0027-work-email-and-verified-domains.md) | Work email, self-service organisations and verified domains | 2026-11-14 | Accepted |
| [0028](0028-organisation-limits.md) | Organisation plans, trials and the admin portal | 2026-11-14 | Accepted |
| [0029](0029-staff-console.md) | A staff console for running Memro | 2026-11-14 | Accepted |
| [0030](0030-owners-read-end-users-memories.md) | Organisation owners can read their users' memories | 2026-11-14 | Accepted |
| [0031](0031-graph-view-at-scale.md) | The memory graph in 2D WebGL, then summaries for millions | 2026-11-14 | Accepted |
| [0032](0032-temporal-facts-provenance-and-audit.md) | Temporal facts, source-aware writes, agent edits and an auditable history | 2026-11-15 | Proposed |
| [0033](0033-similarity-thresholds-and-whole-word-rules.md) | Thresholds use similarity, not the fused score; sentiment and negation match whole words | 2026-11-15 | Accepted |
| [0034](0034-as-of-reads-from-the-archive.md) | "As of" reads: what the agent knew at a past time, from live and archived memories | 2026-11-15 | Accepted |
| [0035](0035-hooks-save-stated-rules.md) | Hooks save the rules a user states, and show them every prompt | 2026-11-18 | Accepted |
| [0036](0036-direction-shared-rulebook-across-tools.md) | Direction: capture, delivery and enforcement, the shared rulebook across agent tools | 2026-11-19 | Proposed |
| [0037](0037-rules-live-in-the-repo.md) | A repo's rules live in the repo, in `.memro/rules.md` | 2026-11-19 | Accepted |
| [0038](0038-local-first-coordination.md) | Local-first coordination: strict on one machine, advisory across machines | 2026-11-29 | Proposed |
| [0039](0039-memro-run.md) | `memro run`, a supervisor for the agents people already use | 2026-11-29 | Proposed |
| [0040](0040-parallel-worktree-coordination.md) | Coordination for parallel worktrees | 2026-12-07 | Proposed |
| [0041](0041-agent-status-protocol.md) | Structured, local-first agent status and retained board history | 2026-12-07 | Proposed |
| [0042](0042-chat-bot.md) | Slack and Telegram bot delivery | 2026-12-07 | Proposed |
| [0043](0043-activity-from-every-agent.md) | Agent activity from every hooked agent | 2026-12-10 | Accepted |
| [0044](0044-project-scoped-memory.md) | Project-scoped memory with a global layer | 2026-12-12 | Accepted |
| [0045](0045-team-spaces.md) | Team spaces: teammates share repo memory and coordination | 2026-12-21 | Accepted |
| [0046](0046-memrod-agent-runtime.md) | memrod as the per-machine agent runtime | 2026-12-22 | Proposed |
| [0047](0047-advisory-first-coordination.md) | Advisory-first coordination with risk-based enforcement | 2026-12-22 | Accepted |
| [0048](0048-memro-dispatches-agent-tasks.md) | Memro dispatches agent tasks | 2026-12-22 | Proposed |
| [0050](0050-remote-agent-control.md) | Remote agent control | 2026-12-23 | Accepted |
| [0051](0051-agent-control-roles.md) | Roles for agent control | 2026-12-23 | Accepted |
| [0052](0052-access-requests.md) | Ask the owner for access | 2026-12-23 | Accepted |
| [0053](0053-two-accounts-one-project.md) | Two accounts on one project | 2026-12-23 | Accepted |
| [0054](0054-integration-agent-and-push-relay.md) | Integration agent, merge queue and push relay | 2026-12-24 | Accepted |
| [0055](0055-agent-identity-and-trust-levels.md) | Agent identity and trust levels | 2026-12-28 | Proposed |
| [0056](0056-working-memory-and-memory-upkeep.md) | Working memory per task, and keeping long-term memory current | 2026-12-28 | Proposed |

Template:

```markdown
# NNNN. Title
Date: YYYY-MM-DD · Status: Proposed | Accepted | Superseded by NNNN

## Context
## Decision
## Alternatives considered
## Consequences
```
