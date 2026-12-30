-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Only new conflict notices request a receipt. Older rows and ordinary
-- messages cannot be reliably identified as warnings from their text.
ALTER TABLE coordination_intents
    ADD COLUMN warning_pending BOOLEAN NOT NULL DEFAULT FALSE;
