-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

ALTER TABLE device_codes
    ADD COLUMN IF NOT EXISTS request_ip TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS request_user_agent TEXT NOT NULL DEFAULT '';
