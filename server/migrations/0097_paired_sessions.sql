-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Older sessions cannot reliably be attributed to a device. Leave them NULL.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS paired_device_name TEXT;
CREATE INDEX IF NOT EXISTS idx_sessions_paired_owner
    ON sessions (user_id, tenant_id, created_at DESC, id)
    WHERE paired_device_name IS NOT NULL;

-- Signing out invalidates outstanding codes. An already paired phone has
-- its own session and stays signed in independently.
ALTER TABLE pair_tokens ADD COLUMN IF NOT EXISTS issuer_session_id UUID
    REFERENCES sessions(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_pair_tokens_issuer ON pair_tokens (issuer_session_id);
