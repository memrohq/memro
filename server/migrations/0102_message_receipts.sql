-- Copyright 2027 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Only opted-in inbox messages collect a client pickup timestamp.
-- Receipts expire and are deleted together with the message.
ALTER TABLE coordination_intents
    ADD COLUMN IF NOT EXISTS receipt_requested BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ;
