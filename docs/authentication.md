# Authentication

> Also on memro.co: [memro.co/docs/authentication.html](https://memro.co/docs/authentication.html)

Every request acts as one agent. There are three credentials; send one.

| Credential | Header | Used by |
|---|---|---|
| API key | `Authorization: Bearer memro_sk_…` | Tools, MCP clients, servers, CI |
| Signed request | `X-Agent-Id`, `X-Timestamp`, `X-Signature`, `X-Signature-Version: 2` | Self-owned agents (SDK `Agent.create()`) |
| Dashboard session | `Authorization: Bearer <session token>` | The dashboard only |

Public endpoints need none: `GET /health`, `POST /identity`,
`GET /identity/{id}`, `GET /assets/{id}` and the sign-in and device-login
endpoints.

## API keys

- Create: `npx memro-cli connect`, or dashboard → **API keys** → **New key**.
  The key is shown once; Memro stores only its SHA-256 hash.
- Use: `Authorization: Bearer memro_sk_…`. The SDKs read `MEMRO_API_KEY`.
- Revoke: dashboard → **API keys** → **Revoke**. It stops working immediately.
- `GET /auth/whoami` tells you which agent a key acts as.
- A key can do everything its agent can, except manage API keys or approve
  device logins. Those need the dashboard.

Treat keys like passwords: keep them out of source control and client-side
code, use one per tool or machine, and revoke any that leak. Keys start with
`memro_sk_` so secret scanners can find them.

## Team keys (teammates sharing memory)

Teammates each keep their own account and key ([ADR 0045](decisions/0045-team-spaces.md)).
An organisation is the team: the owner invites people, and each person
creates a key **for the team**:

- Dashboard → **API keys** → **New key** → **Use for: <organisation> team**, or
  choose it when approving `npx memro-cli connect` in the browser.
- API: `POST /api-keys {"name", "team_id"}`, or `team_id` on
  `POST /auth/device/approve`. Only members of that organisation can.

A team key acts as your own agent, plus:

- **Memory:** what it saves (except `profile` memories) belongs to the team,
  and the owner's sharing policy (`PUT /tenant/{id}/sharing`: listed
  projects, every project, topics, or all memory) decides what teammates'
  agents read. Results name the author. Anything saved before you joined,
  or with a personal key, stays yours.
- **Coordination:** claims, the agents board and `memro send` use the team's
  scope, so every member's agents see each other.
- **Roles decide what it may do:**

  | Role | Reads shared memory | Saves to the team | Claims and messages | Edits teammates' memories | Sharing, members |
  |---|---|---|---|---|---|
  | owner, admin | yes | yes | yes | yes | yes |
  | member | yes | yes | yes | own only | no |
  | viewer | yes | no (saves stay personal) | sees the board only | no | no |
  | billing | no | no | no | no | usage only |

Membership is checked whenever the key's owner is looked up (at most every
30 seconds; at once on the server that removed them). A removed member's
key keeps working as a personal key; their shared memories stay with the
team, still attributed to them.

## Tenant keys (one key for all your users)

For a product that gives each of its own users a separate memory. Memro staff
create an organisation (tenant) for your company and invite its first owner; owners
and admins create server keys (`memro_sk_…`) on the dashboard's **Organization** page,
invite colleagues, and see usage and estimated cost per user there.
Send it from your backend with your user's ID:

```
Authorization: Bearer memro_sk_…
X-Memro-User: u_123
```

- The first request for a user ID creates that user's memory space. There's no
  signup step.
- Each user sees only their own memories. Two companies can use the same user
  IDs without clashing.
- IDs are 1–128 characters: letters, digits and `. _ - : @`. Use your
  internal user ID, not an email address.
- `DELETE /end-user` (with `X-Memro-User`) deletes that user and everything
  they stored.
- A tenant key without `X-Memro-User` gets `400`. Otherwise it has the same
  limits as an API key.

Never put a tenant key in a browser or mobile app: it can act as any of your
users. See [ADR 0025](decisions/0025-tenant-keys-and-end-users.md).

## Signed requests

A self-owned agent signs each request with its ed25519 private key; the
server checks it against the agent ID (the public key). Nothing secret is
sent, and a captured request can't be replayed.

```
payload   = "<timestamp>\n<METHOD>\n<path?query>\n" + <raw body bytes>
signature = ed25519_sign(private_key, payload)          # hex in X-Signature
```

- `timestamp`: Unix seconds, also sent as `X-Timestamp`. It must be within
  5 minutes of the server's clock.
- `METHOD`: uppercase (`GET`, `POST`, …).
- `path?query`: exactly as sent, without the host, e.g.
  `/search?agent_id=ab12…&query=deploy+day&limit=5`. If you call through a
  proxy prefix (e.g. `app.memro.co/api`), sign the path the API receives
  (`/search?…`).
- body: the exact bytes sent; empty for `GET` and `DELETE`. For multipart
  uploads, the full encoded multipart body.

Headers: `X-Agent-Id: <agent id>`, `X-Timestamp`, `X-Signature`,
`X-Signature-Version: 2`.

Each signature is accepted once. Because ed25519 signatures are
deterministic, sending the identical request twice within the same second
gets `401 Request already used`; the SDKs wait for the next second and
re-sign automatically.

Register a self-owned agent with `POST /identity`: its public key plus a
small proof-of-work, about a second of CPU, so agents stay free to create
but costly to create in bulk ([API reference](api-reference.md#post-identity)).
No person or email is involved. The SDKs do this for you:

```python
agent = Agent.create()        # key pair generated locally
agent.save("identity.json")   # the private key can't be recovered; keep this file secret
```

A self-owned agent can mint API keys for its own tools with a signed
`POST /api-keys`. See [Agents that sign themselves up](agents.md) for the
whole flow and the limits of an agent nobody has claimed.

**Legacy v1 signatures** (timestamp + body only, no `X-Signature-Version`)
don't cover the method or URL. Servers reject them by default; set
`ALLOW_LEGACY_SIGNATURES=true` only if older clients require it. New code must use v2.

## Device login (how `npx memro-cli connect` works)

The CLI never sees your email or session. It follows the OAuth device flow
([RFC 8628](https://www.rfc-editor.org/rfc/rfc8628)):

1. `POST /auth/device/code {"client_name": "…"}` →
   `{device_code, user_code, verification_uri_complete, expires_in, interval}`.
2. The CLI shows `user_code` (e.g. `KQZT-HMRW`) and opens
   `verification_uri_complete` in the browser.
3. You sign in to the dashboard, check that the code matches, choose
   **Use for** (personal or one of your teams), and press **Connect**
   (`POST /auth/device/approve {"user_code", "team_id"?}`, dashboard session only).
4. The CLI polls `POST /auth/device/token {"device_code": "…"}` every
   `interval` seconds. It gets `authorization_pending` until you approve,
   then `{api_key, agent_id, api_url, mcp_url}` exactly once.
   `expired_token` after 10 minutes.

Use the same flow to connect your own CLI or desktop app.

## Pairing a phone by QR code

The mobile app signs in by scanning a QR code on a screen where you're
already signed in (the desktop app or the dashboard), with no email code.
The phone never shows a code for someone else to approve.

1. The signed-in screen calls `POST /auth/pair` (session only, at most 20 an
   hour) and shows the returned `token` as a QR code. It expires after two
   minutes and works once. The server keeps only its hash.
2. The phone sends `POST /auth/pair/redeem {"token", "device_name"}` and gets
   its own session (`token`, `user_id`, `email`), never a copy of the
   screen's. Redeem attempts are limited to 20 an hour per address.
3. The screen polls `POST /auth/pair/status {"token"}` until `used` is true,
   then shows "Phone connected" with `device_name`.

A code expires when its issuing session ends, even if two minutes haven't
passed. Signing out of the issuing screen leaves an already paired phone
signed in. Creating and redeeming codes are audited as `device.pair_create`
and `device.pair`.

### List and revoke paired phones

Use a signed-in session for both routes. An API key receives HTTP 403.

- `GET /auth/pair/devices` returns a `devices` array with one entry per
  active QR sign-in, newest first. Each entry has `id`, `device_name`,
  `paired_at`, `expires_at`, and `current`. The last field is true for the
  session making the request. Treat the phone's name as untrusted text.
  Names can repeat, so use the ID to select a session.
- `DELETE /auth/pair/devices/{id}` signs out that session and returns
  HTTP 204. The server records `device.pair_revoke` with the revoked ID.
  Unknown, expired, already revoked, and other users' IDs return HTTP 404.
  Other phones, desktop sessions, and API keys keep working.

Only new pairings appear in the list. Sessions created before migration
0097 have no reliable device association and expire normally. If a QR
code was issued before the upgrade, refresh it before scanning.

## Dashboard sign-in

`POST /auth/login {"email"}` emails a 6-digit code (valid 15 minutes; at
most 5 codes per email per hour). `POST /auth/verify {"email", "code"}`
returns a session token valid for 7 days. Each code allows 5 attempts and
works once. Sessions are meant for the dashboard; use API keys everywhere
else.
