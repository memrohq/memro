-- Cross-worktree notices are rate limited across machines and server replicas.
CREATE TABLE IF NOT EXISTS coordination_conflict_notices (
    scope_key TEXT NOT NULL,
    pair_key TEXT NOT NULL,
    notified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scope_key, pair_key)
);
