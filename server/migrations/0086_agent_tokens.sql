-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- A short-lived token a launcher (Dock, memro run) gets for one agent it
-- starts (ADR 0055). It acts as the launcher's key, but under a session name
-- the server chose, so the agent can't claim another agent's name. Revoking
-- the token, or the key it came from, ends it at once.
CREATE TABLE IF NOT EXISTS agent_tokens (
    id            UUID PRIMARY KEY,
    token_hash    TEXT NOT NULL UNIQUE,
    parent_key_id UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    session       TEXT NOT NULL UNIQUE,
    launcher      TEXT NOT NULL,
    workspace     TEXT NOT NULL DEFAULT '',
    repo          TEXT NOT NULL DEFAULT '',
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at    TIMESTAMPTZ NOT NULL,
    revoked_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS agent_tokens_parent ON agent_tokens (parent_key_id) WHERE revoked_at IS NULL;
