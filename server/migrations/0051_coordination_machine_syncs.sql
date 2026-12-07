-- Keep machine heartbeat metadata even when the machine has no active claims.
CREATE TABLE IF NOT EXISTS coordination_machine_syncs (
    scope_key TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scope_key, machine_id)
);
