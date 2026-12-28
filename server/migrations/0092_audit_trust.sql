-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- How far the actor's identity could be trusted when it acted (ADR 0055):
-- person, declared, authenticated or isolated. Derived by the server from the
-- credential, never from anything the client sends.
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS trust TEXT;
