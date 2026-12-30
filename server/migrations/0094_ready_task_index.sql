-- The machine sync checks a scope's ready tasks on every call (#544); keep
-- that independent of how many finished tasks the scope has.
CREATE INDEX IF NOT EXISTS idx_coordination_tasks_ready ON coordination_tasks(scope_key, updated_at) WHERE state = 'ready';
