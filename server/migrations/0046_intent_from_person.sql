-- Whether a message (intent) was sent by a person signed in to the apps or
-- dashboard, not by an agent's key: only those may answer a memro run
-- agent's permission prompts and questions (ADR 0039).
ALTER TABLE coordination_intents ADD COLUMN IF NOT EXISTS from_person BOOLEAN NOT NULL DEFAULT FALSE;
