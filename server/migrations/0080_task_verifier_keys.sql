-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- A person can create an API key that may submit trusted task verifications
-- (#361). Workers use their own keys, so they can't verify their own work.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS task_verifier BOOLEAN NOT NULL DEFAULT FALSE;
