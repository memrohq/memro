-- Agent activity (ADR 0039 §Activity): what a `memro run` agent is doing and
-- what it says, for the apps' live view. Only for accounts that turn sharing
-- on; kept a day; deleted when sharing is turned off.
CREATE TABLE IF NOT EXISTS coordination_settings (
    scope_key TEXT PRIMARY KEY,
    share_activity BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS coordination_activity (
    id BIGSERIAL PRIMARY KEY,
    scope_key TEXT NOT NULL,
    session TEXT NOT NULL,
    kind TEXT NOT NULL, -- "step" (a tool call) or "message" (the agent's text)
    text TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_coordination_activity_session ON coordination_activity (scope_key, session, created_at DESC);
