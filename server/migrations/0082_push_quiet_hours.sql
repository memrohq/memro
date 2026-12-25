-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Quiet hours per phone (#293): no push between quiet_start and quiet_end in
-- the phone's time zone. What arrives meanwhile waits in the inbox.
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS quiet_start TIME;
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS quiet_end TIME;
ALTER TABLE push_devices ADD COLUMN IF NOT EXISTS quiet_tz TEXT;
