-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Attribute machine-local coordinator presence to the signed-in person who
-- syncs it, so cross-machine conflicts can notify the right people.
ALTER TABLE coordination_machine_syncs
    ADD COLUMN user_id UUID REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX idx_coordination_machine_syncs_user
    ON coordination_machine_syncs (scope_key, user_id, updated_at DESC)
    WHERE user_id IS NOT NULL;

CREATE TABLE coordination_person_conflict_notices (
    id UUID PRIMARY KEY,
    scope_key TEXT NOT NULL,
    recipient_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    other_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    pair_key TEXT NOT NULL,
    session TEXT NOT NULL,
    other_session TEXT NOT NULL,
    resource TEXT NOT NULL,
    message TEXT NOT NULL,
    suggested_order TEXT NOT NULL,
    suggestions JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_coord_person_conflict_inbox
    ON coordination_person_conflict_notices (scope_key, recipient_user_id, expires_at, created_at DESC);
