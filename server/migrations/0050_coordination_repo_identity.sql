-- Stable opaque repo identity and sync mode let machines coordinate across
-- different checkout paths and show the current sync cadence on the board.
ALTER TABLE coordination_presence
    ADD COLUMN IF NOT EXISTS repo_id TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS sync_mode TEXT NOT NULL DEFAULT 'batch';
