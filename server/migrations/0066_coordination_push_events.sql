-- Required Notice: Copyright 2026 Memro (https://memro.co)
-- Durable per-scope cursors for machine SSE invalidations (#276).
CREATE TABLE IF NOT EXISTS coordination_push_events (
    id BIGSERIAL PRIMARY KEY,
    scope_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_coordination_push_events_scope_cursor
    ON coordination_push_events (scope_key, id);
