-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

CREATE TABLE coordination_person_availability (
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    timezone TEXT NOT NULL,
    working_hours JSONB NOT NULL DEFAULT '{}'::jsonb,
    away BOOLEAN NOT NULL DEFAULT FALSE,
    away_until TIMESTAMPTZ,
    away_message TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, user_id),
    CHECK (away_until IS NULL OR away)
);
