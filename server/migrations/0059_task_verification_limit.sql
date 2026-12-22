-- Bound repeated dispatcher verification failures even when the worker attempt
-- itself has not changed. Unspecified policies allow two failures before a
-- human must recover the task.
ALTER TABLE coordination_tasks
    ALTER COLUMN retry_policy SET DEFAULT '{"max_attempts":2,"on":[]}'::jsonb;
