-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Working memory (ADR 0056): what a task needs to carry on after a compaction
-- or a handoff. One record per task, or per repo and branch, filled by the
-- hooks; bounded, and gone a while after the task ends.
CREATE TABLE IF NOT EXISTS working_memory (
    scope_key   TEXT NOT NULL,
    key         TEXT NOT NULL,
    repo        TEXT NOT NULL DEFAULT '',
    lines       JSONB NOT NULL DEFAULT '[]',
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at  TIMESTAMPTZ NOT NULL,
    finished_at TIMESTAMPTZ,
    PRIMARY KEY (scope_key, key)
);
CREATE INDEX IF NOT EXISTS working_memory_expiry ON working_memory (expires_at);
