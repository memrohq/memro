-- Copyright 2027 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- No backfill or rescoring. Existing notes retain equal priority.
ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS importance smallint NOT NULL DEFAULT 2,
  ADD COLUMN IF NOT EXISTS importance_reason text NOT NULL DEFAULT 'legacy default';

-- Check writes immediately. Validate existing rows separately after rollout
-- so deployment does not scan memories under the ALTER TABLE lock.
DO $$ BEGIN
    ALTER TABLE memories ADD CONSTRAINT memories_importance_range
        CHECK (importance BETWEEN 1 AND 3) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
