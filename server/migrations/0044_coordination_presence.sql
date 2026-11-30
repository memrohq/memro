-- What each machine's local coordinator holds (ADR 0038), replaced on every
-- sync. Advisory across machines: other checkouts only meet at merge time.
-- A machine that stops syncing for 30 s drops out of the board.
CREATE TABLE IF NOT EXISTS coordination_presence (
    scope_key TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    session TEXT NOT NULL,
    resource TEXT NOT NULL,
    intent TEXT NOT NULL DEFAULT '',
    since TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scope_key, machine_id, session, resource)
);

CREATE INDEX IF NOT EXISTS idx_coordination_presence_paths
ON coordination_presence (scope_key, (resource COLLATE "C"));
