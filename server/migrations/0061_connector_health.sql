-- Keep provider edit time distinct from the time Memro processed the item.
-- A deletion leaves a version fence even if it arrived before the first poll.
ALTER TABLE connector_items
    ADD COLUMN IF NOT EXISTS source_version TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS deleted BOOLEAN NOT NULL DEFAULT false;

-- Page progress and counts advance together. Never expose a partial pass as
-- the last completed one, even across a worker restart.
ALTER TABLE connector_sources
    ADD COLUMN IF NOT EXISTS items_in_run BIGINT NOT NULL DEFAULT 0;
ALTER TABLE connector_connections
    ADD COLUMN IF NOT EXISTS items_synced_last_run BIGINT NOT NULL DEFAULT 0;

-- Older versions embedded provider response bodies in this user-facing field.
UPDATE connector_connections SET status_detail = 'Sync failed repeatedly. Check access and try syncing again.'
WHERE status_detail LIKE 'Sync keeps failing:%';
