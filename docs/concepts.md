# Concepts

> Also on memro.co: [memro.co/docs/concepts.html](https://memro.co/docs/concepts.html)

## Agents

An **agent** owns memories. Every request acts as exactly one agent, and an
agent can only ever read, search or change its own memories.

An agent's ID is the hex form of an ed25519 public key. There are two ways
to have one:

- **Account agent.** Signing in to the dashboard with your email creates
  one agent for your account. Your tools reach it with
  [API keys](authentication.md#api-keys) from `npx memro-cli@latest connect` or the
  dashboard. This is what most people use.
- **Self-owned agent.** An SDK generates a key pair on your machine
  (`Agent.create()`) and registers only the public key. Requests are
  [signed](authentication.md#signed-requests) with the private key, which
  never leaves your machine. Useful for autonomous agents and for one agent
  per end user in your own product.

## Memories

A memory is up to 10,000 characters of text plus metadata:

| Field | |
|---|---|
| `id` | UUID |
| `content` | The text |
| `memory_type` | `episodic`, `semantic`, `procedural` or `profile` (below) |
| `visibility` | `private` (default), `shared` or `public` |
| `created_at`, `document_date` | When it was stored |
| `event_date` | When the thing it describes happened, if known |
| `session_id` | Optional UUID grouping memories from one conversation |
| `is_atomic` | True for a single extracted fact rather than a raw chunk |
| `entity_tags` | Names, products and places found in the text |
| `confidence` | 0–1. Lowered when the engine consolidates or supersedes the memory |
| `access_count`, `last_accessed_at` | How often search returned it |
| `metadata` | Any JSON object you attach |
| `file_id`, `asset_url` | Set when the memory came from an uploaded file |

If you don't send `event_date`, Memro looks for one in the text ("last
Tuesday", "on 3 March 2026"). Entity tags are always extracted.

Visibility is stored and can be filtered on. Today every memory is readable
only by the agent that owns it, whatever its visibility.

### Memory types

| Type | Holds | Example |
|---|---|---|
| `episodic` | What happened | "We shipped billing v2 and it caused a spike in 500s." |
| `semantic` | What is true | "The billing service is written in Go." |
| `procedural` | How to act | "Run migrations before deploying the API." |
| `profile` | Who someone is | "Ana prefers short answers with code first." |

Send `memory_type: "auto"` (or leave it out over the REST API) and the
server classifies the text for you.

## Search

`GET /search` has three modes:

| Mode | How it ranks | Best for |
|---|---|---|
| `hybrid` (default) | Combines semantic similarity and keyword rank | General recall |
| `semantic` | Embedding similarity only | Paraphrased questions ("who runs infra?") |
| `keyword` | Postgres full-text rank | Exact names, IDs, error strings |

Search covers all of an agent's memories, however old. Semantic search needs an
embedding provider. Memro Cloud has one; a self-hosted server without one
falls back to keyword search. A newly stored memory is searchable by keyword
at once and by meaning a moment later, once its embedding is computed.

Search defaults to at most two results from one source session and diversifies
the remaining hybrid candidates for source and text variety. Set
`max_per_session=0` to remove the per-session cap. `context_mode=session`
returns matches with adjacent turns, grouped by session, with dates and update
markers; the original results list is preserved.

**Temporal search** (`GET /search/temporal`) adds date filters (created or
event date, before/after), session and atomic-only filters, and a recency
boost:

```
score = similarity × (1 − w) + recency × w     recency = 1 / (1 + age_in_days / 30)
```

`w` (`temporal_weight`) is 0.3 by default. Use 0 to ignore age, 1 to rank
purely by recency.

On single-memory saves, Memro can record an `updates` relation from a newer
short decision to an older one. Recall can label that older value as superseded.

For longer notes, the same-account linker looks for an explicit change and
shared terms in the same project. It can also compare dated older notes that
name the same project in their headings. It orders the pair by effective
date (`valid_from`, then `event_date`, `document_date` and creation time).
A match is an unresolved `possible_update` association. Both memories stay
visible in recall. The rules can miss implicit changes or surface a pair
that still needs a closer look.

Save-time checks use a best-effort budget of 200 ms and inspect at most eight
candidates on the normal save path. `MEMORY_UPDATE_DETECTION` enables updates by
default. `GRAPH_WRITE_EDGES` is off by default and also enables association
edges when turned on. Set both flags to false to disable save-time linking.
Changing the flags does not backfill old saves, and batch ingest does not run
this linker.

## The memory engine

Memro can record `updates` for superseding decisions or restatements,
`associated` for shared entities and possible changes, and `derives` for consolidation. A related
memory can supply context on a why/how query when a path is recorded. These
links do not establish causation.

| Endpoint | Does |
|---|---|
| `POST /mee/reason` | Answers a question from memory. Simple questions return the best match; *why/how* questions can follow outgoing links from the best hit, or return the direct match if no path is available. |
| `POST /mee/evolve` | Consolidates eligible short episodes within each project and links contradicting facts with `updates`. See the lesson format below. |
| `POST /mee/resolve` | Given two conflicting memories, picks the more trustworthy (recency, access frequency, confidence). |
| `GET /memory/chain/{id}` | A memory and its directly linked memories visible to the caller. The related list can be empty. |
| `GET /mee/timeline/{id}` | The audit history of a memory (for example when it was created). |
| `GET /analyze/conflicts` | Counts recorded updates and unresolved possible updates. Up to 20 possible updates include both memory IDs for comparison with `POST /mee/resolve`. Compare returns a recommendation and leaves both memories intact. |

### Repeated lessons

When saving a short episodic memory, put a reusable observation on a final line of its own.

```text
The deploy stalled until we applied the missing schema change.
Lesson: Run migrations before starting the billing workers.
```

After three distinct episodes with the same final `Lesson: ` line in the past 30 days,
Memro saves that line once as a private semantic memory. The episodes must
belong to the same agent and project. Keep qualifications and exceptions on
the lesson line. The wording must match exactly, including numbers and negations,
apart from trailing whitespace. A repeated import of identical text counts once.
The system records the lesson as unverified. More matching episodes link to
the active lesson through `derives` without reducing their confidence. Use
`GET /memory/chain/{id}` to inspect the supporting episodes.

The current limit is 197 characters per source episode. Longer notes stay
separate. Short episodes without a lesson line continue to form chronological
summaries in groups of at least three, with their confidence halved. Each run
links at most 50 source episodes. A changed episode triggers a check of its
project and lesson line, including older eligible evidence for the same lesson.
Team memories are excluded.

## Files

`POST /upload` stores a file and extracts its text: PDF, Word (.docx),
PowerPoint (.pptx), Excel (.xlsx), plain text and source code; images are
described with a vision model and audio/video is transcribed (both need the
OpenAI provider). `POST /memory/from-file` turns that text into a memory, or
into several when it is longer than 10,000 characters.

`POST /upload/document` does both in one step for documents: it stores the
file and splits its text into memories.

### Chunking

Long text is split into chunks of at most 1,500 characters. The splitter
keeps paragraphs together where they fit, otherwise whole sentences, and only
cuts a word when the word alone is longer than a chunk. Each chunk starts
with up to 200 characters of whole sentences from the end of the previous
one, so a fact that spans a boundary is still found. Sentence detection
understands abbreviations ("e.g.", "Dr."), initials, decimals and domain
names. Each chunk is a semantic memory linked to its file, with
`metadata: {"source": "<file name>", "file_id", "chunk": n, "chunks": total}`.

Uploaded files are served at `GET /assets/{file_id}`. The random file ID
works as a capability URL (usable in `<img>` tags), so treat it as a secret
if the file is. A file is deleted with the last memory made from it, and all
of an agent's files are deleted with the agent.

## Multi-agent coordination

When multiple agents (or multiple tools) work across a shared codebase or project,
Memro provides server-side atomic leases and non-blocking intents so agents do
not work over each other:

- **Atomic Leases (`/coordination/claim`)**: Acquire exclusive working rights on a
  normalized resource path with a configurable TTL (default 15 minutes, max 2 hours).
  Claims are atomic, eliminating check-then-claim races. Re-claiming your own lease is
  idempotent and extends the lease.
- **Heartbeats (`/coordination/heartbeat`)**: The active lease holder can extend the
  lease duration before it expires. If an agent crashes or stops heartbeating, the
  lease automatically expires and is reaped on the next claim.
- **Releases and Handoffs (`/coordination/release`, `/coordination/handoff`)**: The
  holder can release a completed or abandoned lease. Alternatively, an agent can
  perform a handoff, storing a summary (and optional next agent ID); the next agent
  to claim the resource automatically receives the handoff summary in their claim response.
- **Advisory Intents (`/coordination/intent`)**: Soft, non-blocking declarations of
  intended work that warn other agents before conflicts happen.
- **Pre-action Checks (`/coordination/check`)**: Returns `allow` (unclaimed or held
  by caller), `warn` (active intent by another agent), or `block` (active lease held
  by another agent).
- **Scope Rule**: Claims are shared with agents in the same account or space
  (`tenant:<id>` for tenant spaces, `user:<id>` for agents owned by the same user,
  and `agent:<id>` for unclaimed standalone agents). Leases never leak across scopes.
- **Clean Memory**: Coordination records are stored in dedicated coordination tables
  rather than procedural memories, keeping memory search and recall completely free
  of coordination noise.

