-- The timed scan looks across scopes. The existing (scope_key, created_at)
-- index serves individual boards, but would walk the full event history here.
CREATE INDEX IF NOT EXISTS idx_coordination_recent_waits
    ON coordination_events (created_at, scope_key)
    WHERE outcome IN ('waiting', 'deny', 'claim-blocked');

CREATE INDEX IF NOT EXISTS idx_coordination_waiting_agents
    ON coordination_leases (expires_at, scope_key)
    WHERE released_at IS NULL AND resource LIKE 'agents/%'
        AND status->>'state' = 'waiting_for_you';
