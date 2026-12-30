-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
-- Keep the throttle hint when replaying a disconnected machine's stream.
ALTER TABLE coordination_push_events ADD COLUMN IF NOT EXISTS presence_only BOOLEAN NOT NULL DEFAULT FALSE;
