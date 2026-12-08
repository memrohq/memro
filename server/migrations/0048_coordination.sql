-- Cross-worktree notices are rate limited across machines and server replicas.
CREATE TABLE IF NOT EXISTS coordination_conflict_notices (
    scope_key TEXT NOT NULL,
    pair_key TEXT NOT NULL,
    notified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scope_key, pair_key)
);

-- Stable opaque repo identity and sync mode let machines coordinate across
-- different checkout paths and show the current sync cadence on the board.
ALTER TABLE coordination_presence
    ADD COLUMN IF NOT EXISTS repo_id TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS sync_mode TEXT NOT NULL DEFAULT 'batch';

-- Keep machine heartbeat metadata even when the machine has no active claims.
CREATE TABLE IF NOT EXISTS coordination_machine_syncs (
    scope_key TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scope_key, machine_id)
);

ALTER TABLE coordination_leases ADD COLUMN IF NOT EXISTS status JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE coordination_presence ADD COLUMN IF NOT EXISTS status JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS push_agent_notices (
    scope_key TEXT NOT NULL,
    session TEXT NOT NULL,
    state TEXT NOT NULL,
    transition_key TEXT NOT NULL,
    pushed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scope_key, session, state, transition_key)
);

CREATE INDEX IF NOT EXISTS idx_push_agent_notices_pushed_at ON push_agent_notices (pushed_at);
