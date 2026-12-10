-- Numbered 0052, not 0049: databases that ran the old 0049-0051 coordination
-- migrations (folded into 0048) already have version 49 recorded and would skip it.
-- Daily counts of memories returned by successful searches. Intentionally
-- excludes query text, prompts, and file contents.
CREATE TABLE IF NOT EXISTS memory_recall_counts (
    scope_key TEXT NOT NULL,
    day DATE NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agent_identities(id) ON DELETE CASCADE,
    memory_id UUID NOT NULL,
    count BIGINT NOT NULL,
    PRIMARY KEY (scope_key, day, agent_id, memory_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_recall_scope_day
    ON memory_recall_counts (scope_key, day DESC);
