# 0055. Agent identity and trust levels
Date: 2026-12-28 · Status: Proposed · Builds on 0005, 0045, 0051, 0054

## Context

Every agent has a name, such as `claude-code:471a30ae` or `codex:86bdefa84cb5`.
Agents on one machine send the same Memro key and choose their own name with
`X-Session-Id`, so the server cannot tell them apart. CodeRabbit found this in
#493: an agent can claim to be a task's creator and request changes on it.

Some parts already exist:
- **Run tokens.** `memro_run_` tokens are signed with Ed25519 and scoped to a
  user, workspace, task, repo, session and scopes. They expire. The server
  reads the session from the token, not from the header
  (`workspace_run_token.go`, `taskSession`). Today only Cloud issues them, to
  leased hosts.
- **Human-only actions.** Approving, answering and recovering a task require a
  signed-in person (ADR 0051). An agent key cannot do them.
- **A proxy pattern.** Dock already reports to the Memro board through a
  coordinator outside the sandbox, which proves itself with an HMAC nonce. The
  agent inside never sees a Memro key.

Agents that run as the same OS user can read each other's files and
processes. Any key handed to one of them can be read by the others. Only an
isolation boundary stops that.

## Decision

Memro gives every agent an identity, and records how far that identity can be
trusted. The server takes identity from the connection, never from a name the
agent sends, and it acts only on the trust each level really provides.

1. **Three trust levels**, shown on the board and recorded in each audit event:

   | Level | Agent | What the server knows |
   |---|---|---|
   | L0 Declared | Opened by the person; shared key | A name the agent chose |
   | L1 Authenticated | Holds a short-lived token for one session | Which token sent the request; another agent on the same OS user could steal it |
   | L2 Isolated | Started by a trusted launcher in a sandbox (Dock), credential held outside the sandbox | Which workspace and run sent the request, behind an isolation boundary |

2. **A trusted launcher, not self-registration.** An agent never registers its
   own identity. Dock (or `memro run`) asks Memro for an agent token when it
   starts an agent (`POST /agent-tokens`, with the person's key). The token is
   random, stored hashed like an API key, short-lived and revocable at once.
   It acts as the launcher's key, keeping its team access, but the server
   picks the agent's session name (`codex:dock-3f9a2c1b`) and ignores any name
   the agent sends. It can reach memory, rules and coordination only: never
   keys, tokens, teams, accounts or connectors.

3. **The launcher holds the credential.** In Dock, the host-side process holds
   the run token and authenticates the agent's requests for it. The agent
   inside the sandbox never sees the run token or the person's Memro key.
   Stopping the workspace revokes it.

4. **Capabilities follow the level, a reduced set first:**

   | Action | L0 | L1 | L2 | Person |
   |---|---|---|---|---|
   | Read and save project memory, send messages | Yes | Yes | Yes | Yes |
   | Claim files, finish its own tasks | Yes | Yes | Yes | Yes |
   | Request changes on a task it created (not its own work) | Mistake guard only | Yes | Yes | Yes |
   | Approve, answer, recover, land, deploy | No | No | No | Yes |

   The L0 review check (#493) catches an agent's mistakes, not a deliberate
   forgery. Approving and anything that lands stay with a person, at every
   level.

5. **Order of work.**
   - P0: #493 merges with its L0 limit documented.
   - P1: the server issues agent tokens (#495). Dock asks for one per agent
     and authenticates the agent's requests through its host-side process. P1 and the proxy are one
     build: issuing tokens into the sandbox and pulling them out later is
     wasted work.
   - P2: the board and the audit log show each agent's level. Review and other
     agent-to-agent actions check the level.
   - Later, only when a team needs it: L1 tokens for agents the person opens
     (an audit trail, not a security boundary), and workload identity
     federation (SPIFFE/SPIRE) for an enterprise customer.

## Alternatives considered

- **Per-agent keys for every window first.** Same-user agents can read each
  other's keys, so this adds attribution but no security, at the cost of key
  issuance and revocation for every window.
- **Signed tokens issued by the server.** Run tokens already use Ed25519, but
  a server-side signer needs a key to protect and cannot be revoked before it
  expires without a database check anyway. A hashed token in the database does
  both with less.
- **Trusting names and auditing afterwards.** This is the L0 level today. It
  stays for agents nothing launched, but it cannot authorise anything that
  matters.

## Consequences

- Agent tokens are database tokens, not signed ones, so revoking is immediate
  and no new signing key needs protecting. Cloud's signed `memro_run_` tokens
  for hosted task workers stay as they are.
- A token issued with the person's key proves which token sent a request (L1),
  not that the agent is isolated. Any agent that can read the person's key can
  ask for a token too. L2 also needs the launcher's key out of reach of agents
  outside the sandbox (for example in the macOS keychain, readable only by
  Dock); that is part of #496.
- An agent's level must never be raised by anything the agent sends. Display
  names stay free text.
- L2 is claimed only for what Dock really gives: gVisor and its egress
  allowlist, not a hardware VM.
- Dock's side of P1 is planned in the private dockyad repo. This record covers
  the Memro server.
