-- Required Notice: Copyright 2026 Memro (https://memro.co)
-- Account command queue and machine-bound runner receipts (ADR 0050/0051).
CREATE TABLE IF NOT EXISTS coordination_machine_command_keys (
    scope_key TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    runner_key_id UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scope_key, machine_id)
);

CREATE TABLE IF NOT EXISTS coordination_commands (
    scope_key       TEXT NOT NULL,
    sender_user_id  UUID NOT NULL,
    command_id      TEXT NOT NULL,
    machine_id      TEXT NOT NULL,
    payload         JSONB NOT NULL,
    payload_hash    TEXT NOT NULL,
    status          TEXT NOT NULL CHECK (status IN ('queued','delivered','started','done','failed','rejected','expired')),
    reason          TEXT NOT NULL DEFAULT '',
    expires_at      TIMESTAMPTZ NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scope_key, command_id)
);

CREATE INDEX IF NOT EXISTS idx_coordination_commands_machine_pending
    ON coordination_commands (scope_key, machine_id, created_at)
    WHERE status IN ('queued','delivered');
