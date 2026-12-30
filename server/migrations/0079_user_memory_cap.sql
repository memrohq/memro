-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- A platform admin can give one person's agents a different memory cap than
-- the server's MEMORY_SOFT_CAP. NULL uses the server default; 0 is unlimited.
ALTER TABLE users ADD COLUMN IF NOT EXISTS memory_cap INTEGER CHECK (memory_cap IS NULL OR memory_cap >= 0);
