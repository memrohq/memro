-- Tag cached search results and graphs with the owner's committed memory
-- revision. Existing owners start at NULL. A recreated identity gets a
-- distinct revision even when it reuses the same public key.
ALTER TABLE agent_identities ADD COLUMN IF NOT EXISTS memory_revision UUID;
ALTER TABLE agent_identities ALTER COLUMN memory_revision SET DEFAULT gen_random_uuid();

CREATE OR REPLACE FUNCTION memro_touch_memory_owner() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'memory_relations' THEN
        -- Either endpoint can affect supersession. A deleted endpoint is
        -- already covered by the memories trigger.
        UPDATE agent_identities SET memory_revision = gen_random_uuid()
        WHERE id IN (SELECT agent_id FROM memories WHERE id IN
            (OLD.source_memory_id, OLD.target_memory_id, NEW.source_memory_id, NEW.target_memory_id));
    ELSE
        UPDATE agent_identities SET memory_revision = gen_random_uuid()
        WHERE id IN (OLD.agent_id, NEW.agent_id);
    END IF;
    RETURN NULL;
END $$;

-- Reads update access_count and last_accessed_at. Don't evict on those.
CREATE TRIGGER memro_memory_revision AFTER INSERT OR DELETE OR UPDATE OF
    agent_id, tenant_id, content, memory_type, visibility, session_id, file_id,
    asset_url, project_id, team_id, topics, metadata, confidence, entity_tags,
    created_at, document_date, event_date, is_atomic, relationship_types
ON memories FOR EACH ROW EXECUTE FUNCTION memro_touch_memory_owner();
CREATE TRIGGER memro_vector_revision AFTER INSERT OR UPDATE OR DELETE
ON memory_embeddings FOR EACH ROW EXECUTE FUNCTION memro_touch_memory_owner();
CREATE TRIGGER memro_relation_revision AFTER INSERT OR UPDATE OR DELETE
ON memory_relations FOR EACH ROW EXECUTE FUNCTION memro_touch_memory_owner();
