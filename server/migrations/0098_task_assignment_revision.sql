-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- A task can be reassigned to the same session. Count every ownership
-- write (including handoff, claim and recovery), but not a paths edit.
ALTER TABLE coordination_tasks ADD COLUMN IF NOT EXISTS assignment_revision bigint NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION memro_task_assignment_revision() RETURNS trigger AS $$
BEGIN
    NEW.assignment_revision := OLD.assignment_revision + 1;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS memro_task_assignment_revision ON coordination_tasks;
CREATE TRIGGER memro_task_assignment_revision BEFORE UPDATE OF assignee, machine ON coordination_tasks
    FOR EACH ROW EXECUTE FUNCTION memro_task_assignment_revision();
