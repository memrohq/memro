-- Durable task dispatch and append-only lifecycle history (ADR 0048).
CREATE TABLE coordination_tasks (
    id TEXT PRIMARY KEY,
    scope_key TEXT NOT NULL,
    team_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    after_tasks JSONB NOT NULL DEFAULT '[]'::jsonb,
    base TEXT NOT NULL DEFAULT '',
    machine TEXT,
    assignee TEXT NOT NULL DEFAULT 'any:codex',
    reviewer TEXT,
    state TEXT NOT NULL CHECK (state IN ('queued','ready','claimed','running','waiting_for_input','review_required','changes_requested','approved','landing','completed','blocked','failed','cancelled','needs_attention')),
    review TEXT NOT NULL CHECK (review IN ('none','human','agent')),
    result JSONB,
    question JSONB,
    current_attempt_id TEXT,
    retry_policy JSONB NOT NULL DEFAULT '{"max_attempts":1,"on":[]}'::jsonb,
    requires JSONB NOT NULL DEFAULT '{"repos":[]}'::jsonb,
    test_command TEXT,
    blocked_reason TEXT,
    approved_by TEXT,
    created_by JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_coordination_tasks_scope_repo_state ON coordination_tasks(scope_key, repo, state, created_at);
CREATE INDEX idx_coordination_tasks_team ON coordination_tasks(team_id, created_at) WHERE team_id IS NOT NULL;
CREATE TABLE coordination_task_events (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES coordination_tasks(id) ON DELETE CASCADE,
    scope_key TEXT NOT NULL,
    who TEXT NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    from_state TEXT,
    to_state TEXT,
    note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_coordination_task_events_task ON coordination_task_events(task_id, id);
ALTER TABLE coordination_task_events ADD COLUMN event_type TEXT NOT NULL DEFAULT 'state_changed';
ALTER TABLE coordination_task_events ADD COLUMN attempt_id TEXT;
ALTER TABLE coordination_task_events ADD COLUMN summary JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE coordination_task_events ADD COLUMN actor JSONB NOT NULL DEFAULT '{"kind":"system"}'::jsonb;

CREATE TABLE coordination_task_attempts (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES coordination_tasks(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    machine TEXT NOT NULL,
    session TEXT NOT NULL,
    kind TEXT NOT NULL,
    worker_id TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('current','superseded','expired','completed','cancelled')),
    lease_expires_at TIMESTAMPTZ NOT NULL,
    heartbeat_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(task_id, idempotency_key)
);
CREATE INDEX idx_coordination_task_attempts_task ON coordination_task_attempts(task_id, created_at DESC);
ALTER TABLE coordination_tasks ADD CONSTRAINT coordination_tasks_current_attempt_fk
    FOREIGN KEY (current_attempt_id) REFERENCES coordination_task_attempts(id);

-- Hook reports can be joined to the task's unified event stream when a worker
-- runs under a task attempt. Both columns are nullable for ordinary hooks.
ALTER TABLE coordination_events ADD COLUMN task_id TEXT REFERENCES coordination_tasks(id) ON DELETE SET NULL;
ALTER TABLE coordination_events ADD COLUMN attempt_id TEXT REFERENCES coordination_task_attempts(id) ON DELETE SET NULL;
CREATE INDEX idx_coordination_events_task ON coordination_events(task_id, created_at DESC) WHERE task_id IS NOT NULL;

-- Leased worker capability registry. Workers refresh their lease with each
-- registration; stale entries cannot receive new claims.
CREATE TABLE coordination_workers (
    scope_key TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    machine TEXT NOT NULL,
    tools JSONB NOT NULL DEFAULT '[]'::jsonb,
    repos JSONB NOT NULL DEFAULT '[]'::jsonb,
    slots_free INTEGER NOT NULL DEFAULT 0 CHECK (slots_free >= 0),
    heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    lease_expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY(scope_key, worker_id)
);
CREATE INDEX idx_coordination_workers_machine ON coordination_workers(scope_key,machine,lease_expires_at);

-- Single-use, attempt-scoped bearer tokens for approved hosted task bundles.
-- The opaque token itself is never persisted.
CREATE TABLE coordination_task_export_tokens (
    token_hash TEXT PRIMARY KEY CHECK (length(token_hash)=64),
    task_id TEXT NOT NULL REFERENCES coordination_tasks(id) ON DELETE CASCADE,
    attempt_id TEXT NOT NULL REFERENCES coordination_task_attempts(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX idx_coordination_task_export_attempt ON coordination_task_export_tokens(task_id,attempt_id,expires_at);
