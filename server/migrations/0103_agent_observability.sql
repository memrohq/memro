-- Copyright 2027 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Use the existing daily, 90-day request log. Older counts have no timing
-- or result samples and must never be interpreted as empty searches.
ALTER TABLE request_log
    ADD COLUMN IF NOT EXISTS first_observed_at timestamptz,
    ADD COLUMN IF NOT EXISTS timed_count bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS elapsed_us bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS search_samples bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS search_matches bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_match_at timestamptz;
