CREATE INDEX IF NOT EXISTS idx_coordination_events_session_timeline
    ON coordination_events (scope_key, session, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_coordination_task_events_session_timeline
    ON coordination_task_events (scope_key, (actor->>'session'), occurred_at DESC, id DESC);
