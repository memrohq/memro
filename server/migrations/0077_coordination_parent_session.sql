-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

ALTER TABLE coordination_presence
    ADD COLUMN IF NOT EXISTS parent_session TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_coordination_presence_parent
    ON coordination_presence (scope_key, parent_session)
    WHERE parent_session <> '';
