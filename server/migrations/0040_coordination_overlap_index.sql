-- Byte-ordered indexes for the coordination overlap check (paths inside a
-- folder are a range scan), so a claim stays fast with thousands of agents.
CREATE INDEX IF NOT EXISTS idx_coordination_leases_active_paths
ON coordination_leases (scope_key, (resource COLLATE "C"))
WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_coordination_intents_paths
ON coordination_intents (scope_key, (resource COLLATE "C"));
