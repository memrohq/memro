-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Spend reservations (#380): a model gateway reserves its estimate before it
-- forwards a request, so two gateways can't both spend the last of a cap. A
-- reservation counts against limits until it is settled by the actual spend,
-- released, or it expires (a crashed gateway); totals never include it.
ALTER TABLE coordination_spend_events ADD COLUMN IF NOT EXISTS reserved BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE coordination_spend_events ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_coordination_spend_reservations
    ON coordination_spend_events (scope_key, expires_at) WHERE reserved;
