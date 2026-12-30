-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
-- Keep undo identity with the assignment, independent of connector metadata
-- and the order in which concurrent transactions started.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS team_share_batch UUID;
