-- Claim modes (ADR 0047): an exclusive claim stays a lease; shared and advisory
-- holds are intents tagged with their mode. NULL is an ordinary intent or inbox
-- message. Nullable, so this is safe to apply live.
ALTER TABLE coordination_intents ADD COLUMN IF NOT EXISTS mode TEXT
    CHECK (mode IS NULL OR mode IN ('shared', 'advisory'));
CREATE INDEX IF NOT EXISTS idx_coordination_intents_holds
    ON coordination_intents (scope_key, resource) WHERE mode IS NOT NULL;
