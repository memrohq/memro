-- Project-scoped memory (ADR 0044). NULL is global: found in every project, and
-- what every memory saved before this migration is until the backfill assigns it.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS project_id TEXT;
CREATE INDEX IF NOT EXISTS idx_memories_agent_project ON memories (agent_id, project_id);
