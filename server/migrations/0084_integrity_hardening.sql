-- Integrity hardening from the 2026-12-24 review.

-- 0010 tried to make tenant_id NOT NULL but swallowed failures. Fill any gap
-- with the default tenant (as 0010 did), then require it.
UPDATE agent_identities SET tenant_id = '00000000-0000-0000-0000-000000000000' WHERE tenant_id IS NULL;
UPDATE memories SET tenant_id = '00000000-0000-0000-0000-000000000000' WHERE tenant_id IS NULL;
UPDATE audit_log SET tenant_id = '00000000-0000-0000-0000-000000000000' WHERE tenant_id IS NULL;
ALTER TABLE agent_identities ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE memories ALTER COLUMN tenant_id SET NOT NULL;
ALTER TABLE audit_log ALTER COLUMN tenant_id SET NOT NULL;

-- A memory belongs to its agent's tenant. NOT VALID checks new and changed rows
-- without scanning old ones; the agent's tenant changing carries its memories.
CREATE UNIQUE INDEX IF NOT EXISTS agent_identities_id_tenant ON agent_identities (id, tenant_id);
DO $$ BEGIN
    ALTER TABLE memories ADD CONSTRAINT memories_agent_tenant_fk
        FOREIGN KEY (agent_id, tenant_id) REFERENCES agent_identities (id, tenant_id)
        ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- The audit log is append-only: rows can't be deleted directly (deleting an
-- organisation still removes its rows), and the only change allowed is clearing
-- a deleted memory's content from before/after.
CREATE OR REPLACE FUNCTION audit_log_append_only() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF pg_trigger_depth() <= 1 THEN
            RAISE EXCEPTION 'audit_log rows cannot be deleted';
        END IF;
        RETURN OLD;
    END IF;
    IF (to_jsonb(NEW) - 'before' - 'after') <> (to_jsonb(OLD) - 'before' - 'after')
        OR (NEW.before IS NOT NULL AND NEW.before IS DISTINCT FROM OLD.before)
        OR (NEW.after IS NOT NULL AND NEW.after IS DISTINCT FROM OLD.after) THEN
        RAISE EXCEPTION 'audit_log rows can only have their content cleared';
    END IF;
    RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS audit_log_append_only ON audit_log;
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION audit_log_append_only();
