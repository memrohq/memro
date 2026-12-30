-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- The saving tool/window is distinct from the existing conversation UUID.
ALTER TABLE memories ADD COLUMN saved_by text;
