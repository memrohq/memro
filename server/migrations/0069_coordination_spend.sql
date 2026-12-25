CREATE TABLE coordination_spend_limits (
    scope_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('org','person','project')),
    period TEXT NOT NULL CHECK (period IN ('day','project','run')),
    subject TEXT NOT NULL DEFAULT '',
    project TEXT NOT NULL DEFAULT '',
    cap_usd NUMERIC(12,6) NOT NULL CHECK (cap_usd >= 0),
    warning_percent NUMERIC(5,2) NOT NULL DEFAULT 80 CHECK (warning_percent > 0 AND warning_percent <= 100),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY(scope_key,kind,period,subject,project)
);

CREATE TABLE coordination_spend_events (
    id BIGSERIAL PRIMARY KEY,
    scope_key TEXT NOT NULL,
    event_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    person_id TEXT NOT NULL DEFAULT '',
    project TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL DEFAULT '',
    amount_usd NUMERIC(12,6) NOT NULL CHECK (amount_usd >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(scope_key,event_id)
);
CREATE INDEX idx_coordination_spend_scope_time ON coordination_spend_events(scope_key,created_at DESC);
CREATE INDEX idx_coordination_spend_person_time ON coordination_spend_events(scope_key,person_id,created_at DESC);
CREATE INDEX idx_coordination_spend_project_time ON coordination_spend_events(scope_key,project,created_at DESC);
