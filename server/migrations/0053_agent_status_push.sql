CREATE TABLE IF NOT EXISTS push_agent_notices (
    scope_key TEXT NOT NULL,
    session TEXT NOT NULL,
    state TEXT NOT NULL,
    transition_key TEXT NOT NULL,
    pushed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (scope_key, session, state, transition_key)
);

CREATE INDEX IF NOT EXISTS idx_push_agent_notices_pushed_at ON push_agent_notices (pushed_at);
