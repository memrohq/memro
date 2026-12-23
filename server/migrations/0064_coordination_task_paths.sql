ALTER TABLE coordination_tasks
    ADD COLUMN paths TEXT[] NOT NULL DEFAULT '{}';
