-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

ALTER TABLE coordination_leases
    ADD COLUMN repo_id TEXT NOT NULL DEFAULT '';

ALTER TABLE coordination_intents
    ADD COLUMN repo_id TEXT NOT NULL DEFAULT '';

ALTER TABLE coordination_events
    ADD COLUMN repo_id TEXT NOT NULL DEFAULT '';

ALTER TABLE coordination_projects
    ADD COLUMN alias_names TEXT[] NOT NULL DEFAULT '{}';

CREATE INDEX idx_coordination_leases_repo_scope
    ON coordination_leases (scope_key, repo_id) WHERE released_at IS NULL;

CREATE INDEX idx_coordination_intents_repo_scope
    ON coordination_intents (scope_key, repo_id, expires_at);
