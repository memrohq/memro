-- Copyright 2027 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- No backfill or rescoring. Existing notes retain equal priority.
ALTER TABLE memories
  ADD COLUMN IF NOT EXISTS importance smallint NOT NULL DEFAULT 2 CHECK (importance BETWEEN 1 AND 3),
  ADD COLUMN IF NOT EXISTS importance_reason text NOT NULL DEFAULT 'legacy default';
