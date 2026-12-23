-- Existing memories keep their original timestamp semantics. No backfill.
ALTER TABLE memories
    ADD COLUMN valid_from timestamptz,
    ADD COLUMN valid_until timestamptz,
    ADD COLUMN fact_status text,
    ADD CONSTRAINT memory_valid_interval CHECK (valid_from IS NULL OR valid_until IS NULL OR valid_from < valid_until),
    ADD CONSTRAINT memory_fact_status CHECK (fact_status IN ('confirmed', 'planned', 'cancelled'));
CREATE TRIGGER memro_validity_revision AFTER UPDATE OF valid_from, valid_until, fact_status
ON memories FOR EACH ROW EXECUTE FUNCTION memro_touch_memory_owner();
