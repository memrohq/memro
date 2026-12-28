# Self-hosting

> Also on memro.co: [memro.co/docs/self-hosting.html](https://memro.co/docs/self-hosting.html)

Memro is one Go service plus PostgreSQL with pgvector. The dashboard and the
MCP server are optional. Self-hosting is free for non-commercial use under the
[PolyForm Noncommercial License](../LICENSE); commercial products use Memro
Cloud.

## Run it

### Option 1: Clone the repository (works today)

```bash
git clone https://github.com/memrohq/memro && cd memro
cp .env.example .env              # add OPENAI_API_KEY for hybrid search; set METRICS_TOKEN
docker compose up -d              # API on :8081, dashboard on :5173, Postgres on 127.0.0.1:55432
curl localhost:8081/health
```

The database host port is published on `127.0.0.1:55432` to avoid clashes with existing local Postgres instances on port 5432.

### Option 2: Prebuilt images (no clone required, after v0.1.0 release)

Run Memro in any empty directory without cloning the source tree:

```bash
curl -fsSL https://raw.githubusercontent.com/memrohq/memro/v0.1.0/docker-compose.release.yml -o docker-compose.yml && docker compose up -d
curl localhost:8081/health
```

> **Note:** The prebuilt one-liner downloads `docker-compose.release.yml` with pinned `ghcr.io/memrohq/memro:0.1.0` and `ghcr.io/memrohq/memro-dashboard:0.1.0` images, which become available once tag `v0.1.0` is published to GitHub Container Registry. All environment variables have sensible defaults and `.env` is optional. If `OPENAI_API_KEY` is not provided, the server starts normally and falls back to PostgreSQL keyword full-text search.

### Verifying Container Signatures

Memro releases sign both server and dashboard container images keylessly using Sigstore Cosign during GitHub Actions. Verify image integrity and provenance:

```bash
# Verify the Memro API server image
cosign verify ghcr.io/memrohq/memro:0.1.0 \
  --certificate-identity-regexp 'https://github.com/memrohq/memro/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

# Verify the Memro Dashboard image
cosign verify ghcr.io/memrohq/memro-dashboard:0.1.0 \
  --certificate-identity-regexp 'https://github.com/memrohq/memro/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

### Single-user initialization for local launchers

After migrations, a launcher with container access can run
`docker compose exec -T -e MEMRO_LOCAL_INIT=1 backend memro-api local-init`.
This requires a server build containing the command. The launcher must first
persist a fresh random API key in its private credential store, then pipe it
to stdin (the prefix `memro_sk_` followed by 32 random bytes encoded as
unpadded base64url). Never put the key in command arguments or Compose files.

The command creates a personal account, identity and hashed API key in one
transaction and prints the public agent ID. It requires an empty account
database. Retrying with the same active key returns the same ID. A different
or revoked key cannot take over an existing installation. Back up the local
credential along with the database volume. This does not enable web sign-in
or email delivery, and there is no HTTP bootstrap endpoint.

## Configuration

All settings are environment variables. The common ones:

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | | Postgres with pgvector, required |
| `MIGRATE_DATABASE_URL` | | Optional. Runs startup migrations as this role (the schema owner), so `DATABASE_URL` can be a role row-level security applies to: not a superuser, no `BYPASSRLS`, not the table owner |
| `PORT` | `8081` | |
| `BASE_URL` | `http://localhost:$PORT` | Public URL of the API, used in asset links |
| `APP_URL` | `http://localhost:5173` | Dashboard URL, used by device login |
| `MCP_URL` | `http://localhost:8080/mcp` | Returned to `memro connect` |
| `OPENAI_API_KEY` / `VOYAGE_API_KEY` | | Embeddings. OpenAI also enables image description and audio transcription |
| `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_BASE_URL` | `openai` | Any OpenAI-compatible endpoint works |
| `ALLOWED_ORIGINS` | all | Comma-separated CORS origins for browsers |
| `TRUST_PROXY_HEADERS` | `false` | Set behind a proxy that sets `X-Real-IP` |
| `ALLOW_LEGACY_SIGNATURES` | `false` | Accept legacy v1 signatures (disabled by default; set `true` only if older clients require it) |
| `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_SECONDS` | `200`, `60` | |
| `MEMORY_SOFT_CAP` | `1000` | Memories per agent |
| `SEARCH_HNSW_MIN_DOCUMENTS` | `0` (off) | First [build the optional indexes](operations.md). Positive values opt into approximate vector recall at this many searchable documents in the owner and project scope, including global notes. Team, type, validity and status filters stay exact. Measure top-ten overlap with exact search on representative queries first. Even a full page can omit close neighbors. Set to zero and restart to restore exact search. |
| `SEARCH_HNSW_HALFVEC` | `false` | Use an [optional half-precision candidate index](operations.md#optional-half-precision-candidate-index) with full-precision reranking. Requires a positive HNSW threshold. |
| `DB_WRITE_RESERVE` | `0` | Limit concurrent search and graph reads, including cache revision checks. Choose a reserve smaller than the database pool. See [mixed-load results](benchmarks/recall-520.md). |
| `SEARCH_AGGREGATE_PER_SESSION` | `0` (off) | For questions that count or total things ("how many…", "list all…"), return at most this many results per conversation so more conversations are covered. `3` is the tested value (ADR 0022). A request's own `max_per_session` wins |
| `IDENTITY_POW_BITS` | `20` | Proof-of-work difficulty for agent registration (about a second of CPU) |
| `IDENTITY_POW_REQUIRED` | `false` | Reject registrations without a proof; turn on once your clients send one |
| `UNCLAIMED_MAX_MEMORIES`, `UNCLAIMED_MAX_FILE_BYTES` | `0`, `0` (no cap) | Caps for agents with no owner. A quota policy that implements `extension.UnclaimedCapExemption` can lift them per agent |
| `UNCLAIMED_CAP_HINT` | | Added to the cap message; `{agent_id}` is replaced |
| `METRICS_TOKEN` | | Protects `GET /metrics` and `GET /stats/cache` with `Bearer <token>` (min 32 chars; scheme matched case-sensitively as Prometheus sends it); when unset they answer only direct requests from the server's own machine, never ones a reverse proxy forwards, so set it if Prometheus scrapes through a proxy (logs a warning) |
| `MAX_BODY_BYTES` | `10000000` | |
| `FILE_STORAGE_PATH` | `./data/files` | Uploaded files; back this up |
| `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_HOST_USER`, `EMAIL_HOST_PASSWORD`, `EMAIL_FROM` | | SMTP for dashboard sign-in codes |
| `DEV_LOG_OTP` | `false` | Also log sign-in codes; development only |
| `MEMRO_REQUIRE_RLS` | `false` | Refuse startup unless the runtime role is a non-owner without superuser or BYPASSRLS privileges and both memory tables enforce forced row security. Enable for shared deployments. Otherwise a failed check logs an error. |
| `MIGRATE_ON_STARTUP` | `true` | Apply database migrations at start |
| `CONNECTOR_ENCRYPTION_KEY`, `SLACK_*`, `GITHUB_*` | | Slack and GitHub connectors; see [Connectors](connectors.md#setting-up-the-connectors-self-hosting) |

**Running the server as a limited role.** With `MIGRATE_DATABASE_URL` set to the owner, create the server's role once and grant it what it uses, including tables that later migrations add (run as the owner, here `memro`):

```sql
CREATE ROLE memro_app LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '<password>';
GRANT CONNECT ON DATABASE memro TO memro_app;
GRANT USAGE ON SCHEMA public TO memro_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO memro_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO memro_app;
ALTER DEFAULT PRIVILEGES FOR ROLE memro IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO memro_app;
ALTER DEFAULT PRIVILEGES FOR ROLE memro IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO memro_app;
```

Then set `DATABASE_URL` to `memro_app`. Row-level security does not apply to superusers, `BYPASSRLS` roles or the table owner, so this is what makes it take effect.

The full list with comments is in [.env.example](../.env.example).
