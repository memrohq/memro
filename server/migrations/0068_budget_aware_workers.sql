CREATE TABLE coordination_worker_budget (
    scope_key TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    machine TEXT NOT NULL,
    session TEXT NOT NULL,
    tool TEXT NOT NULL,
    slots_free INTEGER NOT NULL DEFAULT 0 CHECK (slots_free >= 0),
    remaining_quota_percent NUMERIC(5,2),
    drain_only BOOLEAN NOT NULL DEFAULT FALSE,
    last_task_type TEXT NOT NULL DEFAULT '',
    last_task_cost_usd NUMERIC(12,6),
    last_task_duration_ms BIGINT,
    last_task_outcome TEXT NOT NULL DEFAULT '',
    reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY(scope_key, worker_id),
    FOREIGN KEY(scope_key, worker_id) REFERENCES coordination_workers(scope_key, worker_id) ON DELETE CASCADE,
    CHECK (remaining_quota_percent IS NULL OR (remaining_quota_percent >= 0 AND remaining_quota_percent <= 100)),
    CHECK (last_task_duration_ms IS NULL OR last_task_duration_ms >= 0)
);

CREATE TABLE coordination_worker_task_history (
    id BIGSERIAL PRIMARY KEY,
    scope_key TEXT NOT NULL,
    worker_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    task_type TEXT NOT NULL,
    cost_usd NUMERIC(12,6),
    duration_ms BIGINT,
    outcome TEXT NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX idx_coordination_worker_task_history_unique
    ON coordination_worker_task_history(scope_key, worker_id, task_id);
CREATE INDEX idx_coordination_worker_task_history_type
    ON coordination_worker_task_history(scope_key, tool, task_type, occurred_at DESC);

CREATE FUNCTION enforce_worker_budget_drain() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM coordination_worker_budget b
               WHERE b.scope_key=NEW.scope_key AND b.worker_id=NEW.worker_id AND b.drain_only) THEN
        NEW.slots_free := 0;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER coordination_worker_budget_drain
    BEFORE INSERT OR UPDATE OF slots_free ON coordination_workers
    FOR EACH ROW EXECUTE FUNCTION enforce_worker_budget_drain();
