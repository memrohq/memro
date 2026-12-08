-- What the hooks saw on every machine: refusals, waits, worktree warnings,
-- blocked git wipes. The apps' conflict views read these.
CREATE TABLE IF NOT EXISTS coordination_events (
    id BIGSERIAL PRIMARY KEY,
    scope_key TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    session TEXT NOT NULL,
    tool TEXT NOT NULL DEFAULT '',
    outcome TEXT NOT NULL,
    resource TEXT NOT NULL DEFAULT '',
    holder TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_coordination_events_scope ON coordination_events (scope_key, created_at DESC);

-- When each agent last buzzed the account's phones, so every server instance
-- shares one "at most every 10 minutes".
CREATE TABLE IF NOT EXISTS push_waits (
    scope_key TEXT NOT NULL,
    session TEXT NOT NULL,
    pushed_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (scope_key, session)
);
