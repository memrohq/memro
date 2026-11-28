-- Every claim looks up the last handoff note for its file. Without this index
-- that lookup read every lease the account ever held (14 ms per claim at 26k
-- rows), which capped claims far below what the server can do.
CREATE INDEX IF NOT EXISTS idx_coordination_leases_handoffs
ON coordination_leases (scope_key, resource, released_at DESC)
WHERE release_status = 'handoff';
