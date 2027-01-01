# API reference

> Also on memro.co: [memro.co/docs/api-reference.html](https://memro.co/docs/api-reference.html)

Base URL: `https://api.memro.co` (self-hosted: `http://localhost:8081`).
Requests and responses are JSON unless noted. Send a credential as described
in [Authentication](authentication.md); 🔒 marks endpoints that need one.
Errors return a non-2xx status with a plain-text message (see
[Limits and errors](limits-and-errors.md)).

Wherever an endpoint takes an `agent_id` (in the path, query or body) it
must be the authenticated agent's own ID, or you get `403`. When it is
optional, it defaults to the authenticated agent.

- [Account](#account) · [Memories](#memories) · [Search](#search) ·
  [Memory engine](#memory-engine) · [Files](#files) · [Webhooks](#webhooks) ·
  [Identities](#identities) · [API keys](#api-keys) · [Agent tokens](#agent-tokens) · [Health](#health)

---

## Account

### 🔒 `GET /auth/whoami`

```json
{ "agent_id": "3f9a…", "tenant_id": "00000000-…", "user_id": "b1c2…", "auth": "api_key" }
```

`auth` is `api_key`, `signature` or `session`. Dashboard sessions also get `platform_admin` (Memro staff).

### 🔒 `GET /usage`

Today's usage for the agent.

```json
{ "memory_nodes": 128, "memory_limit": 1000, "graph_edges": 14, "reason_calls": 3,
  "deep_reason_calls": 0, "evolve_calls": 1, "warning": null }
```

`memory_limit` is 0 when there is no limit. `warning` is set when the agent
passes 80% of it.

### 🔒 `GET /observability/agent?days=7`

Check the authenticated agent identity over 7 (default) or 30 UTC calendar
days, including today. A tenant key must send `X-Memro-User` for an existing
end user. Reading metrics never provisions a user. Clients sharing an identity
share these counts. A launcher’s restricted agent token cannot read them.

- `writes` covers `POST /memory` and `POST /memories/batch`. Each call counts
  once, including retries and batches. A successful request can reuse an
  existing memory.
- `searches` covers `GET /search` and `GET /search/temporal`. Both groups
  report requests, successes (2xx), client errors (4xx), server errors (5xx),
  last request time, timed request count and mean handler time in milliseconds
  across those timed requests. Missing times are null.
- `with_results`, `empty` and `unknown` split successful searches by outcome.
  A search with five matches counts once. Older calls without a measurement
  are unknown. `last_match_at` is the latest observed nonempty search.
  A result does not prove relevance or use by the agent.

Counts use the existing 90-day request log. They normally lag by five seconds
and can miss unflushed requests, authentication failures and limits enforced
before the handler. The report contains no queries, memory contents, client
strings or memory IDs. Offline-only activity stays on the device.

### 🔒 `GET /stats/temporal`

```json
{ "total_memories": 128, "memories_today": 4, "memories_this_week": 19, "memories_this_month": 61,
  "average_days_between_memories": 0.7,
  "memory_types_distribution": { "episodic": 70, "semantic": 40, "procedural": 8, "profile": 10 } }
```

---

## Memories

### Explicitly share a personal memory with a team

Personal memories remain private by default. A team member with `memory.write`
can opt one of their own non-profile memories into a team project with
`POST /teams/{team_id}/memories/{id}/promote`:

```json
{
  "project_id": "github.com/acme/shop",
  "reason": "This is the team's approved refund rule."
}
```

The team's current sharing policy must already include that project (or one of
the memory's topics in topics mode). The memory keeps its author and ID, and
the reason is stored with it and in the audit event. Other members' agents can
then find it through the existing team-aware search and memory list.

### 🔒 `POST /memory`

| Field | Type | |
|---|---|---|
| `content` | string, required | Up to 10,000 characters |
| `memory_type` | string | `episodic` · `semantic` · `procedural` · `profile` · `auto`. Omitted or `auto`: the server classifies it |
| `visibility` | string | `private` (default) · `shared` · `public` |
| `document_date` | RFC 3339 | Source date, also used to interpret relative dates on creation |
| `valid_from` | RFC 3339 | Inclusive start of the fact's effective interval |
| `valid_until` | RFC 3339 | Exclusive end. Must be later than the start when both are set |
| `fact_status` | string | `confirmed`, `planned` or `cancelled`. Plans and cancellations are excluded from effective-time searches |
| `event_date` | RFC 3339 | When it happened. Omitted: detected from the text if possible |
| `session_id` | UUID | Groups memories from one conversation |
| `is_atomic` | bool | A single fact rather than a raw chunk |
| `metadata` | object | Any JSON |
| `agent_id` | string | Optional; must be your own |

Returns the stored [memory](concepts.md#memories):

```json
{ "id": "8d0e…", "agent_id": "3f9a…", "tenant_id": "00000000-…", "content": "Ana leads the platform team",
  "memory_type": "profile", "visibility": "private", "created_at": "2026-10-19T08:00:00Z",
  "document_date": "2026-10-19T08:00:00Z", "event_date": null, "session_id": null, "is_atomic": false,
  "entity_tags": ["Ana"], "relationship_types": [], "access_count": 0,
  "last_accessed_at": "2026-10-19T08:00:00Z", "confidence": 1, "metadata": null,
  "file_id": null, "asset_url": null }
```

`403` when the agent has reached its memory limit. For an organisation with a plan (ADR 0028), limit refusals are `403` with `Memro-Limit`: `stored_tokens_per_user`, `stored_tokens_total`, `queries_monthly`, `images`, `members` or `trial_ended`; from 80% of a limit, responses carry `Memro-Limit-Warning`.

### 🔒 `GET /memory/agent/{agent_id}`

Most recent memories first. Query: `limit` (default and max 100),
`memory_type`, `visibility`, and `as_of` (RFC 3339): list what the agent knew
at that time, including memories deleted or replaced since (ADR 0034).
Returns an array of memories.

### 🔒 `DELETE /memory/{id}`

`204`, or `404` if the agent has no such memory. The memory is archived: it
leaves search and listings but can be restored. Optional `?reason=…` is kept
in its history.

`?purge=true` removes it for good, with its archived copy and the content
kept in its history (for privacy requests). If the memory was made from an
uploaded file and no other memory, live or archived, uses that file, the
file is deleted too.

### 🔒 `PUT /memory/{id}`

`{"content": "The billing contact is Ana.", "reason": "Marco left in October", "memory_type": "semantic"}`
(`memory_type` optional). Saves the content as a new memory that keeps the
old one's type, visibility, session and event date, archives the old one,
and records the change and reason in both histories. Returns
`{"memory": {…}, "replaced": "<old id>"}`; `404` if the agent has no such
live memory.

The archive and replacement commit together. A concurrent correction to
the same old ID can succeed only once. Omitted dates and fact status carry
over from the old record. Send `null` to clear `event_date`, `valid_from`
or `valid_until`. Use `confirmed` when a plan becomes a fact.

### 🔒 `POST /memory/restore/{id}`

Puts an archived memory back and returns it. `404` if the agent has no such
archived memory.

### 🔒 `GET /memory/history/{id}`

Every audited change to the memory, oldest first, including after it was
archived or purged. `source` is where the change came from (`mcp`,
`dashboard`, `api`, `import:pdf`…; clients may send `X-Memro-Source`),
`actor_type` is `agent` or `user`.

```json
{ "memory_id": "…", "archived": true, "history": [
  { "at": "…", "action": "memory.create", "actor_type": "agent", "actor_id": "3f9a…", "source": "mcp",
    "after": { "content": "The billing contact is Ana.", "memory_type": "semantic", "visibility": "private" } },
  { "at": "…", "action": "memory.delete", "actor_type": "agent", "actor_id": "3f9a…", "source": "mcp",
    "before": { "content": "The billing contact is Ana.", "memory_type": "semantic", "visibility": "private" },
    "reason": "wrong person" } ] }
```

Memories also carry `source` and `author_type` (empty for memories stored
before these fields existed).

### 🔒 `GET /export/{agent_id}`

Every memory, for backups and portability.

```json
{ "agent_id": "3f9a…", "exported_at": "2026-10-19T08:00:00Z", "total": 128, "memories": [ … ] }
```

### 🔒 `POST /memory/generate-atoms`

Splits text into atomic facts without storing them.
Body `{"chunk": "…"}` → `{"atomic_memories": ["…"], "chunk_preview": "…"}`.

---

## Search

### 🔒 `GET /search`

| Query | | |
|---|---|---|
| `query` | required | Up to 500 characters |
| `mode` | `hybrid` | `hybrid` · `semantic` · `keyword` ([how they differ](concepts.md#search)) |
| `limit` | 10 | Max 50 |
| `memory_type` | | Filter |
| `valid_at` | | `now`, an RFC 3339 instant or `all`. Without this parameter, explicit current-state queries can imply `now` |
| `fact_status` | | Match a stored status. Only `confirmed` is compatible with an effective instant |
| `index_status` | false | Set to `true` to check for missing embeddings for the current model |
| `index_wait_ms` | 0 | With `index_status=true`, allow up to 500 ms for background indexing |
| `max_per_session` | 2 | At most this many results per source session; `0` disables the cap. |
| `context_mode` | | Set to `session` to return matched turns with adjacent turns and dates, grouped by session. |
| `min_similarity` | server setting | Optional cosine-similarity floor in the range 0..1; lower-scoring hits are omitted. |
| `resolve_conflicts` | `true` | Mark older conflicting memories as superseded; pass `false` to opt out. |
| `agent_id` | yours | |

`keyword` mode matches memories containing any of the query's words (ranked by
how many, and how close together), so a natural-language question finds them.
`hybrid` combines semantic and keyword candidates with equal weight.

```json
{ "results": [ { "memory_id": "8d0e…", "content": "Ana leads the platform team", "score": 0.91,
                 "similarity": 0.63, "memory_type": "profile", "created_at": "2026-10-19T08:00:00Z", "asset_url": null } ],
  "mode": "hybrid", "latency_ms": 42, "total": 1 }
```

The response includes `supports_validity: true`. Use `valid_at` to search for
facts effective at an instant. Without an explicit start, the event date,
document date or creation time supplies the start, in that order.
Use `valid_at=all` to include inactive records, which can carry
`inactive_reason` (`planned`, `cancelled`, `expired` or `upcoming`).
The memory listing's `as_of` instead reconstructs what had been recorded.

With index checks enabled, `index_pending: true` means embeddings were
still missing at the last check. Search returns the available results.
The field is omitted when false or when no check was requested.

`score` orders the results: in `hybrid` mode it comes from the ranks in the
semantic and keyword lists, so the top results score high even when nothing
is relevant. `similarity` is the cosine similarity between the query and the
memory (absent when either has no embedding). Set `min_similarity` (or the
server's `SEARCH_MIN_SIMILARITY`) to abstain from lower-scoring hits. The
threshold defaults to 0 until calibrated for the configured embedding model.
It applies only when a query vector is available. Keyword-only searches and
fallback during a model outage can return hits without a similarity score.

`context_mode=session` adds a `contexts` array. Each item groups matched turns
with the nearest visible turn before and after each match, timestamps and
supersession markers. Access, project and validity filters apply before
neighbor selection. The ordinary `results` array remains unchanged.

New batch saves preserve the supplied order of turns within a session.
This does not change the dates of the underlying events or documents.
Older imports whose turns have identical creation timestamps have no
recoverable order within that timestamp.

Covers all of the agent's memories, however old. Identical searches are cached for up to 5 minutes;
the cache is cleared when the agent's memories change.

### 🔒 `GET /search/temporal`

| Query | | |
|---|---|---|
| `query` | required | |
| `after_date`, `before_date` | RFC 3339 | Filter on when the memory was stored |
| `after_event_date`, `before_event_date` | RFC 3339 | Filter on when the event happened |
| `session_id` | UUID | |
| `atomic_only` | bool | |
| `temporal_weight` | 0.3 | 0..1, [how much recency counts](concepts.md#search) |
| `limit` | 10 | Max 50 |

```json
{ "results": [ { "memory_id": "8d0e…", "content": "Shipped billing v2", "document_date": "2026-10-01T09:00:00Z",
                 "event_date": "2026-10-01T00:00:00Z", "is_atomic": false, "score": 0.74,
                 "temporal_context": "Observed: 2026-10-01, Occurred: 2026-10-01" } ],
  "total": 1 }
```

---

## Memory engine

See [Concepts → The memory engine](concepts.md#the-memory-engine).

### 🔒 `POST /mee/reason`

Body `{"query": "why did 500s spike after the billing release?"}`.

```json
{ "answer": "I've identified a causal link between your memories: …", "why": "Expanded graph from memory …",
  "based_on": ["8d0e…", "1a2b…"], "confidence": 0.82, "paths": [["8d0e…", "1a2b…"]] }
```

Rate limit: 20 per minute per agent.

### 🔒 `POST /mee/evolve`

No body. → `{"memories_evolved": 5, "patterns_identified": ["…"], "diff": {…}}`.
Rate limit: 5 per minute.

### 🔒 `POST /mee/resolve`

Body `{"memory_a_id": "…", "memory_b_id": "…"}` (both yours) →
`{"Resolved": "<winning id>"}` or `{"Ambiguous": ["<a>", "<b>", "<expires_at>"]}`.
Rate limit: 10 per minute.

### 🔒 `GET /mee/timeline/{memory_id}`

```json
{ "memory_id": "8d0e…", "events": [ { "timestamp": "2026-10-19T08:00:00Z", "action": "memory.create",
                                     "details": "Action performed on memory 8d0e…" } ] }
```

### 🔒 `GET /memory/chain/{memory_id}`

```json
{ "root_memory": { "memory_id": "8d0e…", "content": "…", "relation_type": null, "confidence": null },
  "related_memories": [ { "memory_id": "1a2b…", "content": "…", "relation_type": "updates", "confidence": 0.9 } ] }
```

### 🔒 `GET /memory/graph`

The caller's newest memories as a graph, for the dashboard's 3D view. Query: `limit` (default 300, max 1000). Coordination entries (claims, handoffs) are left out.

Results are cached per agent and `limit` for up to 5 minutes. Saving or deleting a memory, new relations and connector syncs clear the cache, so the graph shows them on the next request. The `memro_graph_view_cache_hits_total` and `memro_graph_view_cache_misses_total` metrics count cache use.

Links have one of these types:
- a stored relation: `updates` (newer → older), `extends`, `derives`, and so on;
- `mentions`, from a memory to an entity node (`entity:<tag>`) that at least two of the memories mention;
- `same_session`, between consecutive memories of one conversation.

```json
{ "nodes": [ { "id": "8d0e…", "kind": "memory", "label": "Deploy runs on GCP…", "content": "Deploy runs on GCP Cloud Run",
               "memory_type": "semantic", "confidence": 1, "session_id": "5f1c…", "at": "2026-10-20T09:00:00Z", "val": 3 },
             { "id": "entity:deploy", "kind": "entity", "label": "deploy", "val": 2.5 } ],
  "links": [ { "source": "8d0e…", "target": "entity:deploy", "type": "mentions" } ],
  "truncated": false }
```

### 🔒 `GET /analyze/conflicts`

`{"total_conflicts": 3, "unresolved_conflicts": 1, "avg_resolution_time_sec": 0}`

---

## Files

Multipart uploads. The request body limit is 10 MB.

### 🔒 `POST /upload`

Form fields: `file` (required), `agent_id` (required, your own).

```json
{ "file_id": "c4d5…", "file_name": "notes.pdf", "file_type": "pdf", "file_size": 48213,
  "extracted_text": "Quarterly planning starts in March…" }
```

`file_type` is `pdf`, `image`, `audio`, `text`, `docx`, `xlsx`, `pptx` or
`unknown`. Text is extracted from PDF, Word, PowerPoint, Excel and text/code
files; images are described and audio/video transcribed when the server has
an OpenAI key. `extracted_text` is null when nothing could be extracted
(legacy .doc/.xls/.ppt are stored but not read).

### 🔒 `POST /memory/from-file`

Body `{"file_id": "…", "memory_type": "semantic", "visibility": "private"}` →
`{"memory_id": "…", "memory_ids": ["…"], "chunks": 1, "file_id": "…", "content": "…"}`.
The memory's content is the extracted text. Text longer than 10,000
characters is [chunked](concepts.md#chunking) into several memories:
`memory_ids` lists them and `memory_id` is the first.

### 🔒 `POST /upload/image`

Form field `image`. Describes the image with a vision model and stores the
description as an episodic memory with `asset_url` pointing at the image.
Returns the memory. Needs an OpenAI key on the server.

### 🔒 `POST /upload/document`

Form field `document`: a PDF, Word, PowerPoint, Excel or text file (type
detected from the name, or the content). Stores the file and its text as
[chunks](concepts.md#chunking) of up to 1,500 characters, returned as an
array of memories, each with `file_id` and `metadata.chunk`/`chunks`. Each
chunk counts against the memory limit. `400` for unsupported or unreadable
files.

### `GET /assets/{file_id}`

Serves an uploaded file. No credential: the random file ID acts as the
access token.

---

## Webhooks

### 🔒 `POST /hooks`

Body `{"event_type": "memory_created", "url": "https://…"}` → `201`.
See [Webhooks](webhooks.md). A webhook added with an API key is deleted when
that key is revoked; add it with a dashboard session or a signed request to
keep it.

### 🔒 `GET /hooks/{event_type}`

The agent's webhook URLs for that event: `["https://…"]`.

### 🔒 `DELETE /hooks`

Body `{"event_type": "memory_created", "url": "https://…"}` → `204`, or `404`.

---

## Identities

### `POST /identity`

Registers a self-owned agent. Body
`{"public_key": "<64 hex chars>", "pow": {"timestamp": <unix seconds>, "nonce": "<1-64 letters or digits>"}}`
→ `{"agent_id": "<same>"}`. Registering an existing key changes nothing.

No account is needed, so registering costs a little work and is rate-limited:
- **Proof-of-work.** `pow` is a nonce whose SHA-256 over
  `memro-identity-v1:<public_key>:<timestamp>:<nonce>` starts with
  `difficulty` zero bits (see `GET /identity/pow`), with a timestamp within
  10 minutes of server time. The SDKs solve it for you (about a second). A
  proof that is sent is always checked (`400` if invalid); servers that set
  `IDENTITY_POW_REQUIRED=true` also reject registrations without one.
- **Rate limit.** Each client address may register 20 agents an hour (`429`
  beyond that).

### `GET /identity/pow`

The proof-of-work a registration needs:
`{"algorithm": "sha256", "message": "memro-identity-v1:<public_key>:<timestamp>:<nonce>", "difficulty": 20, "required": false, "max_age_seconds": 600, "nonce": "1-64 letters or digits"}`.
Servers older than this endpoint answer `404`; register without a proof.

### `GET /identity/{agent_id}`

`{"id": "…", "created_at": "…"}`: whether the agent is registered. Its
owner and tenant are not public; an agent sees its own with
`GET /auth/whoami`.

### 🔒 `DELETE /identity/{agent_id}`

Deletes the agent with all its memories, files, API keys and webhooks.
`204`. Irreversible. Needs a dashboard session or a request signed with the
agent's private key; API keys get `403`, so a key leaked from a tool's config
cannot destroy the agent.

### 🔒 `DELETE /account`

Deletes the signed-in person's account. Body: `{"confirm": "you@example.com"}`,
the account's email. `204`. Irreversible. Dashboard and app sessions only; API
keys get `403`.

It deletes their agents with every memory, file, API key, webhook and
connection, their sessions and registered phones, their personal coordination
data, and the shared projects they own. What their agents did in a team stays in
the team's history, and audit entries stay without the email address.

`409` with the reason when they are the only owner of an organisation, are
Memro staff, or the server's `extension.AccountGuard` refuses, e.g. because
a subscription is still active.

### Agent keys (ADR 0013)

An agent's ID never changes; these are the keys allowed to sign for it.
`signing` keys act for the agent; `recovery` keys may only use the three
routes below. Name the signing key in `X-Key-Id`; without it the key is the
agent ID (the original key). Managed by the agent itself (signed request) or
its owner (dashboard session); API keys get `403`.

| | |
|---|---|
| 🔒 `GET /identity/{agent_id}/keys` | `[{"public_key", "role", "created_at", "revoked_at"}]` |
| 🔒 `POST /identity/{agent_id}/keys` | Body `{"public_key", "role", "proof", "proof_timestamp"}` → `201`. `proof` is the new key's hex signature over `"memro-agent-key\n{agent_id}\n{public_key}\n{proof_timestamp}"` (Unix seconds, within 5 minutes). `409` if the key belongs to an agent already; keys are never reused. |
| 🔒 `DELETE /identity/{agent_id}/keys/{public_key}` | `204`. `409` for the last signing key of an unowned agent with no recovery key. |

---

## API keys

Managed from the dashboard (session) or by a self-owned agent (signed
request). API keys can't manage API keys (`403`).

| | |
|---|---|
| `GET /api-keys` | `[{"id", "name", "prefix", "created_at", "last_used_at", "team_id"}]` (`team_id` null for a personal key) |
| `POST /api-keys` | Body `{"name", "team_id"?}` (≤ 60 chars) → `{"id", "name", "prefix", "key"}`. `key` is shown only here. `team_id` makes a team key ([Authentication](authentication.md#team-keys-teammates-sharing-memory)); `403` unless you're a member. |
| `DELETE /api-keys/{id}` | `204` |

### Agent tokens

A launcher (Dock, `memro run`) holding a person's API key gets one token per
agent it starts ([ADR 0055](decisions/0055-agent-identity-and-trust-levels.md)).
The token acts as that key, keeping its team access, under a session name the
server chooses: `X-Session-Id` and `session_id` sent with the token are ignored.
It can use memory, rules and coordination only.

| | |
|---|---|
| `POST /agent-tokens` | API key only. Body `{"tool", "launcher", "workspace"?, "repo"?, "ttl_seconds"?}`; `tool` and `launcher` are lowercase names (`codex`, `dock`), `ttl_seconds` 60–86400 (default 8 hours) → `201 {"id", "token", "session", "expires_at"}`. `token` (`memro_agt_…`) is shown only here. |
| `GET /agent-tokens` | `{"tokens": [{"id", "session", "launcher", "workspace", "repo", "created_at", "expires_at"}]}`: your live tokens, never the secrets. |
| `DELETE /agent-tokens/{id}` | `204`. The token stops working at once. Revoking the API key that issued it ends it too. |

Device login endpoints are described in
[Authentication](authentication.md#device-login-for-memro-cloud).

## Teams (ADR 0045)

| | |
|---|---|
| `GET /tenant/{id}/sharing` | Any member (dashboard session). `{"mode": "projects"\|"topics"\|"all", "all_projects", "projects": [ids], "topics": [words]}`. No policy yet means projects mode with none listed: nothing is shared. |
| `PUT /tenant/{id}/sharing` | Owners and admins. Same body; at most 500 projects and 100 topics. Applies to every member's agents at once. Projects are project ids (the dashboard hashes a repo URL the way the CLI does). |

With a team key:

- `POST /memory` saves to the team (except `profile`), and takes `topics`
  (up to 10 lower-case words) for topic sharing.
- `GET /search`, `GET /search/temporal` and `GET /memory/agent/{id}` also
  return what the team's policy shares, limited to the current project.
  Each result and session neighbor carries its own `scope` (`personal` or
  `team`). Team memories include the saver's email in `author` when available.
  Personal memories omit the email. A teammate's newer
  memory in the same project marks an older one superseded.
- `PUT` and `DELETE /memory/{id}` work on a teammate's shared memory for
  owners and admins (`404` for members).
- Coordination uses the team's scope; viewers get `403` on claims, messages
  and sync.

---

## Tenants

Platform administration (ADR 0012). Ordinary accounts live in the shared
default tenant and get `403` from all of these.

| | |
|---|---|
| 🔒 `POST /tenant` | Body `{"name", "domain", "owner_email"?}` → the tenant; with `owner_email`, `{"tenant", "owner_invite": {"invite", "link", "emailed"}}`. Platform admins only. |
| 🔒 `GET /tenant/{id}` | Platform admins, or an agent of that dedicated tenant. |
| 🔒 `GET /tenant/{id}/usage?hours=24` | Same rule; `hours` is capped at 2160 (90 days). |
| 🔒 `POST /tenant/{id}/api-keys` | Body `{"name"}` → `{"id", "tenant_id", "name", "prefix", "key"}`. Issues a tenant key, which is shown once. The organisation's owners and admins, or platform admins; not for the default tenant. See [Tenant keys](authentication.md#tenant-keys-one-key-for-all-your-users). |
| 🔒 `GET /tenant/{id}/api-keys` | The tenant's active keys (no secrets). Owners, admins, platform admins. |
| 🔒 `DELETE /tenant/{id}/api-keys/{key_id}` | Revokes a tenant key and the webhooks it registered. Owners, admins, platform admins. |
| 🔒 `DELETE /end-user` | With a tenant key and `X-Memro-User`: deletes that end user, their memories and their files → `204` (`404` if there's no such user). |
| 🔒 `GET /tenant/{id}/end-users/{agent_id}/observability?days=7` | Same agent report for one end user of this organisation. Requires an owner, admin or authorised platform admin dashboard session. The view is audited. |
| 🔒 `GET /tenant/{id}/usage/members?month=2026-11` | Usage per end user for a month (default: this one): `{"month", "active_members", "members": [{"user", "agent_id", "metrics", "cost_usd"}], "totals", "cost_usd", "embedding_model"}`. `cost_usd` is an estimate from list prices. The organisation's members, platform admins, or the tenant's own key. No memory content (owners and admins read that with the endpoint below). |
| 🔒 `GET /tenant/{id}/end-users/{agent_id}/memories?limit=` · `…/graph?limit=` | Owners and admins (and platform admins): one end user's memories (newest, at most 100) or memory graph, read-only. Each view is written to the organisation's audit log (`end_user.memories.view`, `end_user.graph.view`). `404` for anyone not an end user of this organisation (ADR 0030). |
| 🔒 `GET /orgs` | Dashboard session: the organisations you belong to, `[{"tenant_id", "name", "role"}]`. |
| 🔒 `GET /tenant/{id}/members` | Members and roles. Any member. |
| 🔒 `PATCH /tenant/{id}/members/{user_id}` | Body `{"role"}`: `owner`, `admin`, `billing` or `viewer`. Owners and admins; only owners make or change owners. `409` if it would leave no owner. |
| 🔒 `DELETE /tenant/{id}/members/{user_id}` | Removes a member (owners and admins), or leave yourself (anyone). `409` for the last owner. |
| 🔒 `POST /tenant/{id}/invites` | Body `{"email", "role"}` → `201 {"invite", "link", "emailed"}`. Owners and admins; only owners invite owners. Emailed when email is set up; the link works once, for that address, for 7 days. |
| 🔒 `GET /tenant/{id}/invites` · `DELETE /tenant/{id}/invites/{invite_id}` | Pending invitations; cancel one. Owners and admins. |
| 🔒 `POST /invites/accept` | Dashboard session, body `{"token"}` → `{"tenant_id", "name", "role"}`. `403` if signed in with a different address than the one invited. |
| 🔒 `GET /orgs/discover` | Dashboard session: `{"email", "domain", "work_email", "orgs": [{"tenant_id", "name", "requested"}]}`, the organisations holding your email's domain verified that take join requests (ADR 0027). |
| 🔒 `POST /orgs` | Dashboard session with a work email, body `{"name"}` → `201 {"tenant_id", "name", "role": "owner", "trial_started"}`, on the trial (ADR 0028); `trial_started` is false when the creator's email domain already had one, and the trial starts ended. `403` for free or throwaway mailboxes; at most 5 per person (`429`). |
| 🔒 `POST /orgs/{id}/join-requests` | Ask to join → `202`. Only for organisations listed by `/orgs/discover`; `404` otherwise. |
| 🔒 `PATCH /tenant/{id}` | Body `{"join_policy": "invite" \| "request"}`. Owners and admins; `request` needs a verified domain (`409`). |
| 🔒 `GET /tenant/{id}/join-requests` | Pending requests `[{"id", "user_id", "email", "created_at"}]`. Owners and admins. |
| 🔒 `POST /tenant/{id}/join-requests/{request_id}` · `DELETE …` | Approve with body `{"role"}` (default `viewer`; only owners grant `owner`), or decline → `204`. |
| 🔒 `GET /tenant/{id}/domains` | `{"domains": [{"domain", "verified", "verified_at", "checked_at", "txt_name"?, "txt_value"?}], "join_policy"}`. Owners and admins. |
| 🔒 `POST /tenant/{id}/domains` | Body `{"domain"}` → `201` with the TXT record to add (`_memro-challenge.<domain>`, `memro-verify=<token>`). Free and throwaway domains get `400`; at most 10 per organisation. |
| 🔒 `POST /tenant/{id}/domains/{domain}/verify` | Looks up the TXT record now → the domain. `422` until the record is found, `409` if another organisation holds the domain verified, `502` if DNS failed. Re-checked weekly afterwards. |
| 🔒 `DELETE /tenant/{id}/domains/{domain}` | Removes a claim or a verified domain → `204`. |
| 🔒 `GET /tenant/{id}/limits` | `{"limits": {"plan", "max_stored_tokens_per_user", "max_stored_tokens_total", "max_queries_monthly", "max_members", "allow_images", "trial_ends_at", "trial_notice"?, "updated_at"} \| null, "stored_tokens", "queries_this_month", "seats", "data_deleted_at"?}`; `null` limits means the server default applies (ADR 0028). Any member, platform admins. |
| 🔒 `PUT /tenant/{id}/limits` · `DELETE …` | Platform admins only. Body `{"plan": "trial" \| "enterprise" \| "custom"}` plus any of the fields above to replace the plan's preset (`null` = no limit or no end). Trial: 100k stored tokens and 5k queries a month shared, 3 seats, no images, 30 days; enterprise: none. `DELETE` restores the server default (on Memro Cloud, the tier the organisation bought). |
| 🔒 `GET /admin/tenants` | Platform admins: the newest 500 organisations `[{"id", "name", "created_at", "self_serve", "limits", "stored_tokens", "queries_this_month", "end_users", "members", "domains"}]`. |
| 🔒 `GET /admin/overview` | Platform admins: Memro-wide counts `{"users", "staff", "active_users_30d", "organisations", "orgs_on_trial", "orgs_trial_ended", "orgs_trial_ending_7d", "orgs_on_contract", "agents", "end_users", "memories", "stored_tokens", "queries_this_month"}` (ADR 0029). |
| 🔒 `GET /admin/users?q=` | Platform admins: the newest 500 people, or those whose email contains `q`: `[{"id", "email", "created_at", "last_sign_in", "agents", "memories", "stored_tokens", "staff", "orgs"}]`. |
| 🔒 `PUT /admin/staff/{user_id}` · `DELETE …` | Platform admins: grant or revoke staff rights → `204`. `409` for your own rights or the last staff member. |
| 🔒 `GET /admin/users/{id}` · `GET /admin/tenants/{id}` | Platform admins: everything about a person (agents, keys, sign-ins, organisations, usage by month, audit log) or an organisation (members, invitations, domains, keys, limits, usage by month, audit log). |
| 🔒 `POST /admin/users/{id}/{action}` · `POST /admin/tenants/{id}/{action}` | Platform admins. `suspend` (body `{"reason"}`), `unsuspend`, `revoke-keys`, and for people `sign-out`. A suspended account's every request gets `403` with `Memro-Account: suspended`. Not for yourself, or for staff. |
| 🔒 `DELETE /admin/users/{id}` · `DELETE /admin/tenants/{id}` | Platform admins, body `{"confirm": "<email or name>"}`: deletes the person (their own agents' data; `409` while they're an organisation's only owner) or the organisation with all its users' data. Irreversible. |
| 🔒 `GET /admin/activation?days=30` | Staff dashboard sessions only. Counts non-staff personal signups over 7 (default) or 30 UTC dates. `agent_active` counts users with a successful agent write or search, `saved` counts users with a successful write, and `matched_after_save` requires a later nonempty search by the same identity. The search can return any memory. `day_7_active` counts successful agent usage on UTC day seven among `day_7_eligible` signups whose seventh day has ended. Dashboard traffic is excluded. Agent activity starts when instrumentation ships, so earlier cohorts have incomplete coverage. |
| 🔒 `GET /admin/activity?action=` | Platform admins: `{"sign_ups", "organisations"}` per day for 30 days, `"queries"` per month, and `"feed"`: the newest 100 audit events, optionally those whose action starts with `action`. |

Platform admins act only through a dashboard session; their API keys and
signed requests get `403`.

---

## Connectors

[Connectors](connectors.md) sync provider content into the agent's memory.
These routes require a dashboard session. API keys and signed requests get `403`.

| | |
|---|---|
| `GET /connectors` | `{"providers": [{"name", "enabled", "sources_managed_by"}], "connections": [Connection]}` |
| `POST /connectors/{provider}/authorize` | For enabled providers with `kind: "oauth"`, returns `{"url"}`. Open it in the same browser for the callback cookie. `503` if the connector isn't configured. |
| `POST /connectors/{provider}/token` | For enabled providers with `kind: "token"`, send `{"fields": {"token": "…"}}` using the names in the provider's `fields` array. |
| `GET /connectors/{id}/sources` | `[{"id", "name", "private", "enabled", "last_synced_at"}]` |
| `PUT /connectors/{id}/sources` | For `sources_managed_by: "memro"`, send `{"enabled": {"C0123": true, "C0456": false}}` (≤ 500) to get the updated list. |
| `POST /connectors/{id}/sync` | Sync now; also resumes a paused connection. `202` |
| `DELETE /connectors/{id}` | Disconnect. `?delete_memories=true` also deletes its memories. → `{"deleted_memories": n}` |

A `Connection` is `{"id", "provider", "account_id", "account_name",
"external_user_id", "external_user_name", "status", "status_detail",
"created_at", "last_synced_at", "sources_enabled", "sources_total",
"memories", "pending_jobs", "manage_url", "last_error", "items_synced_total",
"items_synced_last_run", "sync_lag_seconds", "next_retry_at"}`. `status` is
`active`, `paused`, `error` or `revoked`. Reconnect a revoked account.

Read the status card from `GET /connectors` → `connections[]`. All health fields are read-only.
The scheduler syncs each source independently, so a run means one full source pass across all pages.

| Field | Meaning |
|---|---|
| `last_synced_at` | RFC 3339 time of the most recently completed source pass, or `null` before the first completion. |
| `last_error` | Plain English explanation of an outstanding error or scheduled retry. Empty string when clear. `status_detail` retains the connection-level reason for a pause, error or revocation. |
| `items_synced_total` | Current distinct live source items across this connection, excluding tombstones. Slack counts individual messages. `memories` counts chunks separately. |
| `items_synced_last_run` | Source records processed in the last completed pass, including unchanged records and work queued for rendering. Starts at zero. An interrupted page contributes only when it finishes. |
| `sync_lag_seconds` | Whole seconds since `last_synced_at`, clamped at zero, or `null` before the first completion. |
| `next_retry_at` | Earliest scheduled retry time in RFC 3339, or `null` when none is pending. Ordinary sync jobs are excluded. |

OAuth redirects use `GET /connectors/{provider}/callback`. Slack events use
`POST /connectors/slack/events`. The other six native providers use
`POST /connectors/{provider}/webhook`. Catalog providers use polling.

---

## Coordination

Multi-agent coordination for claiming work, heartbeating, releasing, handing off, and declaring non-blocking advisory intents across agents in the same account or space.

### 🔒 `POST /coordination/claim`

Claim a resource ([ADR 0047](decisions/0047-advisory-first-coordination.md)).
`mode` is `exclusive` (the default: one holder, an atomic lease), `shared`
(any number of holders, never alongside an exclusive one) or `advisory`
(never blocks or is blocked; the reply's `holders` names who else holds it).
Resources needn't be files: `port/3000@laptop`, `migration/0054`,
`deploy/staging`.

Request body:
```json
{
  "resource": "src/auth.go",
  "intent": "refactor oauth flow",
  "ttl_seconds": 900,
  "mode": "exclusive"
}
```

A shared or advisory claim answers `{"granted", "mode", "resource", "holders": [{"session", "mode", "intent"}]}`;
a refused one adds `holder_session` and `holder_mode`. `POST /coordination/release`
frees either kind.

Response (granted):
```json
{
  "granted": true,
  "lease_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "expires_at": "2026-10-23T01:15:00Z",
  "handoff_summary": "Previous agent finished interface definitions"
}
```

Response (denied - held by another agent):
```json
{
  "granted": false,
  "holder": "agent-pubkey-hex",
  "holder_session": "default",
  "intent": "implementing jwt parsing",
  "expires_at": "2026-10-23T01:10:00Z"
}
```

Re-claiming your own active lease is idempotent and extends it.

### 🔒 `POST /coordination/heartbeat`

Extend an active lease held by the calling agent.

```json
{
  "resource": "src/auth.go",
  "ttl_seconds": 1800
}
```
→ `{"renewed": true, "expires_at": "2026-10-23T01:30:00Z"}`

### 🔒 `POST /coordination/release`

Release a held lease. Status is `completed` or `abandoned`.

```json
{
  "resource": "src/auth.go",
  "status": "completed"
}
```
→ `{"released": true, "resource": "src/auth.go"}`

### 🔒 `POST /coordination/handoff`

Atomically releases the lease with status `handoff`, storing a summary and optional target agent ID for the next claimer.

```json
{
  "resource": "src/auth.go",
  "summary": "Completed token parser, needs error test coverage",
  "next_agent_id": "target-agent-id"
}
```
→ `{"handed_off": true, "resource": "src/auth.go"}`

### 🔒 `POST /coordination/check`

Advisory check for lease and intent conflicts without claiming.

```json
{
  "resource": "src/auth.go",
  "intent": "review auth flow"
}
```
→ `{"decision": "allow|warn|block", "reason": "...", "details": {...}, "intents": [...]}`.
- `allow`: Unclaimed, expired, or held by calling agent.
- `warn`: Active non-blocking intent logged by another agent in the same scope.
- `block`: Active exclusive lease held by another agent in the same scope.

### 🔒 `GET /coordination/active`

List active leases and intents in the calling agent's scope. Optional query param `?resource=prefix`.

→ `{"leases": [...], "intents": [...]}`

Coordination requests and synced rows with a registered `repo_id` use that
project's scope and require project membership. Requests and rows without
`repo_id` remain in the team scope.

### 🔒 `POST /coordination/message-receipts`

Set `receipt_requested` to true on an inbox intent to opt in. After picking up
a message, the receiving client posts `{"ids":["<message UUID>"]}` with its
`X-Session-Id`. Send 1–50 IDs per request. The server returns 204 and
records the first receipt only for active messages addressed to this session
in this account or team. It ignores unmatched and repeated IDs.

Check `received_at` on the matching ID in `GET /coordination/active?resource=inbox/<session>`.
Supply your `X-Session-Id` on reads. Only the sender and the addressed
session see the receipt fields, including on unfiltered requests.
The timestamp disappears with the message. A missing receipt is inconclusive
when clients are offline or running an older release. A shared credential can
declare a session name. Never use pickup as identity verification, permission
to proceed, or proof that work was completed.

### 🔒 `POST /coordination/warning-receipts`

When a hook marks a conflict notice with `warning_pending: true` as seen,
it sends `{"ids":["<notice UUID>"],"repo_id":""}` with its `X-Session-Id`.
Group 1–50 IDs by the notice's `warning_repo_id` (empty for the account
or team inbox). The API returns 204. Ordinary messages, expired notices,
other sessions' warnings and duplicate receipts have no effect.

Each first receipt adds a `warning-received` timeline event with the notice ID.
The Prometheus histogram `memro_coordination_warning_delivery_seconds` measures
server time from notice creation to receipt, including network delay.
It records hook consumption only. A receipt does not prove that a person read
the warning. Older clients, offline-only hooks and failed reports contribute
no samples. Receipt failures never cause redelivery.

### 🔒 `GET /coordination/inbox`

Everything waiting on the person across machines and tools, built from agents'
status: `approval` (a permission prompt, with `approval.request_id`,
`action_digest`, `tool`, `summary` and the `remote` run fields that
`POST /coordination/commands` needs to approve or deny it), `question` (an agent
waiting for you), `conflict` (a predicted overlap) and `tests_failed`. Approvals
come first, then the oldest. The latest status per session comes from a live
lease or fresh machine sync. For synced approvals, use `remote.machine_id`,
`run_id`, `agent_id`, `session_id`, `generation` and `attempt_id` when present.
The display name in `machine` is not a command target. An item disappears once the agent's status
changes, so an answer from any device clears it everywhere.

The board keeps low-severity symbol matches in `symbol_conflicts` when the
scanner knows only a name. These hints do not send inbox messages. If a
later scan resolves the match to medium or high severity, both agents can
still receive a notice for that contract change.

When a cross-person conflict is confirmed, both involved people also receive a
`person_conflict` item with the other person's email, sessions, resource,
suggested merge order and options to wait, coordinate, split or rebase. These
notices are deduplicated across machines and remain for seven days. The same
`person-conflict-notified` event is available in the coordination event feed
for team chat integrations.

→ `{"items": [{"id", "kind", "session", "machine", "task", "detail", "since", "approval"?, "remote"?, "other_person"?, "other_session"?, "resource"?, "suggested_order"?, "suggestions"?}]}`

`POST /coordination/inbox/{id}/dismiss` dismisses a person-level conflict item
for its recipient and returns `204`. Other people and missing or expired items
receive `404`.

### 🔒 `PUT /devices/quiet-hours`

`{"token", "start": "22:00", "end": "07:30", "time_zone": "Asia/Kolkata"}`
silences push on that phone during the window (it may wrap past midnight).
Empty `start` and `end` clear it. What arrives meanwhile waits in the inbox.
`404` when the token isn't registered for this account.

### 🔒 `POST /coordination/sync`

Replace this machine's team and project presence snapshots. The request may
include `project_ids`, and each lease, history card, or event may carry its own
`repo_id`. Rows for registered projects the caller cannot access are skipped;
the successful response includes their canonical IDs in `denied_repo_ids` so
the rest of the machine's team and authorized project presence can still sync.

### 🔒 `POST /coordination/intent`

Declare a soft, non-blocking intention for a resource without acquiring a lease.

```json
{
  "resource": "src/auth.go",
  "intent": "planning migration to v2",
  "ttl_seconds": 1800
}
```
→ `{"logged": true}`

### 🔒 Project path ownership

`GET /coordination/projects/{repo_id}/ownership` lists explicit path owners for
a registered project. Add `?resource=<canonical-repo/path>` to resolve the
most-specific matching path prefix:

```json
{"resource":"memro/cli/private/a.go","owner":{"path_prefix":"cli/private","owner_user_id":"...","updated_at":"..."}}
```

Team owners and admins set or remove a prefix with `PUT` or `DELETE` on the
same route. `PUT` takes `{"resource":"memro/cli","owner_user_id":"<team user UUID>"}`;
`DELETE` takes `{"resource":"memro/cli"}`. The owner must belong to the team
and have access to the project. A deeper prefix takes precedence over its
parent. Project members can read the map; other team members cannot.

Path-owner lookups omit owners who no longer have project access.

Team owners and admins can preview and apply one of the repository's supported
CODEOWNERS files at `POST /coordination/projects/{repo_id}/ownership/import/preview`
and `POST /coordination/projects/{repo_id}/ownership/import/apply`. Both take
`{"source":".github/CODEOWNERS","content":"..."}`; apply also requires the
`preview_hash` returned by preview. The importer matches exact member emails
and GitHub logins from active GitHub connections, and requires project access.
Unmapped owners and unsupported patterns are returned in the preview and do
not reject other valid rules. Only root-anchored literal paths and directory
prefixes (for example, `/Makefile` or `/docs/`) are supported; unanchored
patterns, glob, negation and character-class patterns are reported as
unsupported. If a later broader rule would override an earlier narrower rule
under GitHub's last-match-wins behavior, the narrower rule is reported as
shadowed because Memro gives narrower prefixes precedence. Since the ownership
map stores one owner per prefix, rules resolving to multiple members are also
reported as unsupported. Apply upserts mapped prefixes and leaves other
explicit ownership entries unchanged.

### 🔒 Project person handoff

`POST /coordination/projects/{repo_id}/handoffs` reassigns the caller's queued
or ready tasks and hands off their active holds to another project member.
The request requires a summary; `to_user_id` is optional and defaults to the
path owner who owns the most matching paths in the person's tasks and holds.
Team owners and admins may pass `from_user_id` to hand off another person's
work. The response records the task and hold counts.

```json
{"to_user_id":"<optional project member UUID>","summary":"Finish the CLI path and keep the coverage."}
```

`GET /coordination/projects/{repo_id}/handoffs` returns durable notifications
for the authenticated receiver. The notice keeps the handoff summary after a
reconnect. Running tasks stay with their current worker.

### 🔒 Project member availability

Each project member sets their own timezone, weekly local working hours and
away status with `PUT /coordination/projects/{repo_id}/availability`:

```json
{
  "timezone": "America/Los_Angeles",
  "working_hours": {"monday":[{"start":"09:00","end":"17:00"}]},
  "away": true,
  "away_until": "2026-12-30T17:00:00Z",
  "away_message": "Back next week"
}
```

Use `away:false` to clear away status. `GET` on the same route lets project
members see saved schedules and away status. Path-owner lookups include the
owner's availability when it has been set. Default handoff suggestions skip
members who are currently away; they do not skip people outside their working
hours.

### 🔒 `POST /coordination/tasks`

Create a task ([ADR 0048](decisions/0048-memro-dispatches-agent-tasks.md)). `after` holds task IDs or `pr:<repo>#<n>` references. Tasks with unfinished dependencies start `queued`; failed/cancelled dependencies block them.

```json
{
  "repo": "memro",
  "title": "Add task dispatch",
  "brief": "Implement the server task lifecycle",
  "after": [],
  "base": "main",
  "machine": "buildbox-1",
  "assignee": "any:codex",
  "review": "human",
  "reviewer": null,
  "retry_policy": {"max_attempts": 2, "on": []},
  "test_command": null,
  "requires": {"tool":"codex", "repos":["memro"], "can_commit":true}
}
```

`machine` is null or a local `memrod` hostname. `workspace:<workspace-id>` is
reserved for the hosted workspace runner; a local dispatcher does not claim
it. Orca/SSH host IDs are only a future possibility. `review` defaults to
`human`. Only the user identified by the optional `reviewer` UUID may decide
a configured review. If `reviewer` is null, the task creator or a team
owner/admin may decide. Neither agent keys nor `X-Session-Id` authorize review.
`retry_policy.max_attempts` defaults to 2 verification failures before the task
enters `needs_attention`. Automatic retries remain off.
Human dashboard requests select a team with `X-Team-Id`.
`test_command` is null to use land detection (`.memro/land-test`, then
`package.json`, `go.mod`, or pytest); the resolved command is saved in
`result.verification.tests.command`. In `requires`, null means no requirement.

The response uses the canonical task shape, including attempt, question, result,
blocked reason, created_by, retry policy, and RFC 3339 UTC timestamps.

### 🔒 `GET /coordination/tasks?repo=&state=&assignee=&machine=`

List tasks in the caller's coordination scope. All filters are optional.
`GET /coordination/tasks/{id}` returns one task in that scope.

`memro task suggest <id>` calls `GET /coordination/tasks/{id}?suggest=true`.
It returns `task_id`, `repo` and up to three `suggestions` with `session`,
`machine`, `tool` and `remaining_quota_percent`. It never assigns or wakes an agent.
Only queued or ready tasks qualify. Project access is checked again on each request.

Candidates are idle Codex or Claude Code sessions in that repo with a live
lease or recent sync and a status event within ten minutes. Helpers, current
assignees and sessions with an active attempt are skipped. Machine and tool
constraints apply. Extra repository or commit requirements need a matching
worker registration with capacity. Known quota above 15% ranks highest.
Unknown, expired or private quota appears as `null` and ranks last.
These are self-reported hints. Assignment and claim checks still apply.

### 🔒 `PUT /coordination/tasks/{id}`

To change a queued or ready task's owner, send `assignee` and optionally
`machine`. Include `expected_assignee` with `assignee` to update only if the
current owner still matches. To guard against another pickup by that same
owner, also pass the task's `assignment_revision` as `expected_assignment_revision`.
The revision advances on assignee or machine writes. A paths edit leaves it unchanged.
The server checks both under the same row lock. A mismatch returns HTTP 409
and leaves the task unchanged. Automatic pickup uses both checks.
Send dependency or path changes in a separate request.

Updates `after` and `requires` while a task is queued or ready. The server
rejects dependency cycles on create and update with `400
{"error":"dependency_cycle","path":[...]}`. Task ID dependencies are scoped
to the same team or owner. External PR dependencies remain unresolved until a
future integration reports them landed.

### 🔒 `GET /coordination/tasks/graph?repo=`

Returns `{"nodes":[{"id":"tsk_...","state":"queued"}],"edges":[{"from":"tsk_parent","to":"tsk_child"}]}`.
Edges represent task-ID `after` dependencies; external PR dependencies are not
task graph nodes.

### 🔒 `POST /coordination/workers`

Workers refresh a 90-second capability lease. `slots_free` is the number of
currently free execution slots.

```json
{"worker_id":"wkr_1","machine":"subal-mbp","tools":[{"kind":"codex","model":"gpt-x","can_commit":true,"sandbox":"workspace-write"}],"repos":["memro"],"slots_free":2}
```

The 200 response includes `heartbeat_at` and `lease_expires_at`. Re-posting
refreshes the worker lease.

### 🔒 `GET /coordination/workers`

Lists currently leased workers in the caller's team or owner scope.

### 🔒 `PUT /coordination/spend/limits`

Sets a hard spend cap by organisation, person, or project, with a warning
threshold. `period` is `day`, `project`, or `run`; personal limits default to
the signed-in user. Organisation and project limits in a team require policy
management permission.

```json
{"kind":"org","period":"day","cap_usd":25,"warning_percent":80}
```

### 🔒 `POST /coordination/spend/check` and `POST /coordination/spend/report`

Check a run's estimate before it starts, then report incremental cost with a
unique `event_id`. The API returns HTTP 402 when a hard cap blocks more work;
replayed report IDs do not add spend twice.

```json
{"event_id":"usage-17","run_id":"run-17","project":"atlas","task_id":"tsk_123","amount_usd":0.18}
```

### 🔒 `GET /coordination/spend/today`

Returns today's spend totals by agent, person, project, and task in the caller's
team or owner scope.

### 🔒 `POST /coordination/workers/budget`

Reports a worker's remaining quota and most recently completed task's cost and
duration. A report at or below 15% quota drains the worker: new claims are
disabled and its queued or ready tasks return to `any:<tool>` for another
matching worker. A task report without a quota reading keeps the worker's
previous quota and drain state. Send a reading above 15% to resume new claims.
A quota update without `last_task_type` keeps the previous task measurements.
A new task report replaces those measurements, including any missing cost
or duration. Memro deduplicates task history by worker and task ID.

```json
{"worker_id":"wkr_1","machine":"subal-mbp","session":"codex:dispatch-17","tool":"codex","slots_free":2,"remaining_quota_percent":12,"last_task_id":"tsk_123","last_task_type":"bugfix","last_task_cost_usd":0.18,"last_task_duration_ms":42000,"last_task_outcome":"success"}
```

### 🔒 `GET /coordination/workers/budget`

Returns the latest budget and drain state for workers in the caller's team or
owner scope.

Hosted workspace workers use a short-lived, workspace/task scoped
`coordination:workspace-dispatch` token. It permits claim, heartbeat, question,
result, and verification writes for that task. It never authorizes answers,
human reviews, or recovery; those require a human session. The token must also
be revocable by memro-cloud.

### 🔒 `POST /coordination/tasks/{id}/claim`

The only operation that takes a ready task. It checks the state, optional
machine, eligible assignee, and `idempotency_key` atomically, creates an
attempt, and moves the task to `claimed`. It also requires a live registered
worker on that machine with a free slot satisfying `requires`; otherwise it
returns `409 {"error":"not_capable"}`. `requires.tool`, `requires.repos`, and
`requires.can_commit` constrain the matching tool record and repo coverage.
Repeating the key from the same
worker returns the same attempt; another worker receives `409`.

```json
{"machine":"subal-mbp", "session":"codex:dispatch-17", "idempotency_key":"run-17"}
```

Attempts contain worker machine/session/kind and claimed, heartbeat, and lease
expiry times.

### 🔒 `POST /coordination/tasks/{id}/attempts/{attempt_id}/heartbeat`

Extend the current attempt lease. Expired or superseded attempts are fenced
with `409`.

### 🔒 `POST /coordination/tasks/{id}/transition`

Worker transitions carry `attempt_id`; stale attempts receive `409`. An agent's
result and test report are claims only. Before the task can move to
`review_required`, the trusted dispatcher outside the sandbox must verify the
commit exists, descends from `base`, has a non-empty diff, and rerun the
detected land test command (`--test`, `.memro/land-test`, or detection). A
successful verification is recorded as `result.verification` with commit,
diff_files, tests, `verified_by` (`memrod@<machine>`), and UTC `at`. Failed
verification returns the task to `running` and records a redacted note; review
surfaces show dispatcher verification. The claiming worker submits verification
using the same authenticated credential and worker session as its claim.
Hosted workers may renew their signed token for the same workspace.
A verification the worker submits with its own credential is kept for the
reviewer but marked `self_reported`: it never approves, lands or exports by
itself, so a person approves. To let `review: none` tasks approve
automatically, a person creates a **task verifier key**
(`POST /api-keys {"name": "...", "task_verifier": true}`, from a signed-in
session) and gives it to the dispatcher as `MEMROD_VERIFIER_KEY`. The
dispatcher then sends its verification with that key:

```json
POST /coordination/tasks/{id}/verify
{"attempt_id":"att_7f3c","verification":{"commit":"…","base":"…","is_descendant":true,"diff_files":["…"],"tests":{"command":"go test ./...","status":"passed","exit_code":0},"verified_by":"memrod@host-a","at":"2026-12-25T00:00:00Z"}}
```

It applies only to the current attempt (`409 stale_attempt` otherwise), only
while the task is `running` or `changes_requested`, and only to that commit: a
worker's later self-reported report can't replace it, and a new commit needs a
new verification. Any other key gets `403`.
With `review: none`, approval follows a trusted verification automatically
and is audited. Both automatic and human approvals bind the current attempt
to its verified commit.

After approval the claiming worker starts landing with the current attempt.
The execution lease may have ended by then.

```json
{"attempt_id":"att_7f3c"}
```

`POST /coordination/tasks/{id}/land` returns:

```json
{"export_url":"/coordination/tasks/tsk_01J/attempts/att_7f3c/bundle","token":"<base64url token>","expires_at":"2026-12-22T04:22:03Z"}
```

The worker fetches `export_url` with `Authorization: Bearer <token>`. The
server owns token issuance, state checks, attempt fencing, single-use
consumption, and streaming. Bundle bytes come from `extension.TaskBundles`
provided through `app.WithTaskBundles`; without that extension the endpoint
returns `501 {"error":"not_available"}`. Expired, invalid, or reused tokens
return 403, and a stale attempt returns `409 {"error":"stale_attempt"}`.
If the result or verification commit differs from the approved commit,
the server refuses both token issuance and bundle download. Completion
requires `attempt_id` and `main_commit`. The merge commit may differ from
the reviewed commit and cannot replace the stored verification.
The bundle contains `base..commit`. After fetching, the landing worker reports
the landing outcome at `POST /coordination/tasks/{id}/transition`:

```json
{"to":"completed","attempt_id":"att_7f3c","main_commit":"fedcba98"}
```

For a failed landing, send `to: "failed"` with
`note: {"kind":"land_failed","summary":"<redacted summary>"}`.

```json
{
  "to": "review_required",
  "attempt_id": "att_7f3c",
  "note": "work complete",
  "result": {
    "branch": "codex/x", "commit": "abc123", "pr_url": null,
    "tests": {"command": "npm test", "status": "passed", "summary": "292 passed"},
    "verification": {"commit":"abc123", "base":"9fd998bb", "is_descendant":true, "diff_files":["server/tasks.go"], "tests":{"command":"npm test", "status":"passed", "exit_code":0, "summary":"292 passed"}, "verified_by":"memrod@subal-mbp", "at":"2026-12-22T04:22:00Z"},
    "summary": "Implemented task dispatch"
  }
}
```

Verification failure is sent as `to: "running"` with a structured note:
`{"kind":"verification_failed","reason":"not_descendant|empty_diff|tests_failed","summary":"..."}`.
The server records a `verification_failed` event. Once the task's failure-event
count reaches `retry_policy.max_attempts`, it enters `needs_attention`.

Lifecycle: `queued → ready → claimed → running → waiting_for_input → running →
review_required → changes_requested → running → review_required → approved →
landing → completed`. `blocked`, `failed`, `cancelled`, and `needs_attention`
are explicit outcomes. Completing work, approval, and landing are separate.

### Hosted-workspace landing export contract (memro-cloud integration)

After review approval, the landing worker requests the attempt-scoped hosted
export. The canonical response is:

```json
{"export_url":"/coordination/tasks/tsk_01J/attempts/att_7f3c/bundle","token":"<short-lived single-task and attempt token>","expires_at":"2026-12-22T04:22:03Z"}
```

The token contains 32 random bytes encoded as base64url; the server stores only
its SHA-256 hash and marks it used after authorization. It is valid for 10
minutes. The bundle is a `git bundle` containing
`base..commit`; it is available only after approval and is fenced by the
attempt ID at `GET /coordination/tasks/{id}/attempts/{attempt_id}/bundle`
using the returned token. Fetching while the task is not approved returns 403;
a stale attempt returns `409 {"error":"stale_attempt"}`; expired, invalid,
or reused export tokens return 403. The
landing worker then transitions `landing` to `completed` with `main_commit`,
or to `failed` with `{"kind":"land_failed","summary":"..."}`. This
handoff requires the hosted workspace export service in memro-cloud. The API
server owns issuance, expiry, approval checks, attempt fencing, single-use
consumption, and streaming. A deployment supplies bundle bytes through
`extension.TaskBundles` (`app.WithTaskBundles`); without it, the bundle route
returns `501 {"error":"not_available"}`.

### 🔒 `POST /coordination/tasks/{id}/question`

The worker requires `attempt_id`; the task moves to `waiting_for_input`.

```json
{"attempt_id":"att_7f3c","text":"Run migrations on staging?","kind":"approval"}
```

`kind` is `question` or `approval`.

### 🔒 `POST /coordination/tasks/{id}/answer`

Human session only. The answer must identify the attempt that asked the
question. It records the authenticated user and returns the task to `running`.

```json
{"answer":"yes", "attempt_id":"att_7f3c"}
```

### 🔒 `POST /coordination/tasks/{id}/review`

Human session only. Both decisions require the current `attempt_id` and record
the authenticated user. As with answers and recovery, an omitted attempt
returns 400 and a stale attempt returns 409 with `error: "stale_attempt"`.

```json
{"decision":"changes", "attempt_id":"att_7f3c", "note":"Add a concurrent transition test."}
```

`approve` moves to `approved`; `changes` moves to `changes_requested`.

### 🔒 `GET /coordination/tasks/{id}/recover`

Run `memro task recover <id>` to inspect an attempt before deciding whether to
offer the task back to the worker pool. Requires task read access and, for
registered repos, project access. Like reading a task, this records overdue
lease expiry. It never assigns work or applies a recovery decision.

The response includes the task and attempt IDs, heartbeat and lease times,
remaining attempts, and activity flags. It omits paths, messages and turn text.

- `not_expired` means the task is outside recovery.
- `check_worker` means a lease or synced presence is live, Memro saw a task turn
  or reported write conflict within ten minutes, or a matching end report is missing.
- `review_manually` covers pending questions, exhausted retries and other
  cases requiring inspection.
- `likely_abandoned` requires an expired running or claimed attempt, a terminal
  report on the worker machine since its heartbeat (same session or supervised
  child tagged with both task and attempt IDs), no live activity
  or recent task turn, and a remaining retry. Only here is `suggest_retry` true.

Session reports are advisory. Confirm the worker has stopped before using the
printed retry command. The human-only POST below rechecks the attempt and limit.

### 🔒 `POST /coordination/tasks/{id}/recover`

Human session only. `attempt_id` must match the attempt shown to the human; a
stale view returns `409 {"error":"stale_attempt","current_attempt_id":"..."}`.

```json
{"action":"retry", "attempt_id":"att_7f3c", "note":"agent box rebooted"}
```

Recovery checks for lease expiry even if no client has read the task since
the worker disconnected. If a response is lost, read the task and its events
before deciding whether to act again. A repeated decision for a task that
has already resumed or moved to a new attempt returns 409.

`resume` renews the same attempt and preserves its result. It restores
`waiting_for_input` if that attempt has an unanswered question. Otherwise
it returns to `running`. Resume an expired attempt before answering its question.

`retry` fences the old attempt and returns the task to `ready`. The previous
question remains in the event history. The `cancel` action fences
the attempt and blocks dependents. Cancel is also valid from blocked, failed,
ready, and queued tasks. Use an explicit `"attempt_id": ""` to cancel a task
with no current attempt.

### 🔒 `GET /coordination/tasks/{id}/events`

Returns the append-only task stream, including linked hook plan/conflict events:
`{"events":[...],"next":null}`. Events keep summaries, never terminal output.

---

## Health

### `GET /health`

```json
{ "status": "ok", "db": "ok", "vector_store": "ok", "embeddings": "enabled" }
```

`503` with `"status": "degraded"` when the database is unreachable.

