-- Tag cached search results and graphs with the owner's committed memory
-- revision. Existing owners start at NULL. A recreated identity gets a
-- distinct revision even when it reuses the same public key.
ALTER TABLE agent_identities ADD COLUMN IF NOT EXISTS memory_revision UUID;
ALTER TABLE agent_identities ALTER COLUMN memory_revision SET DEFAULT gen_random_uuid();

-- PostgreSQL disallows UPDATE OF with transition tables. Ignore read
-- accounting, but include every other field (including validity in 0063).
CREATE FUNCTION memro_memory_changed(before_row memories, after_row memories)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
    before_row.access_count := after_row.access_count;
    before_row.last_accessed_at := after_row.last_accessed_at;
    RETURN before_row IS DISTINCT FROM after_row;
END $$;

CREATE FUNCTION memro_touch_memory_owners() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    owners text[];
    owner_id text;
BEGIN
    IF TG_TABLE_NAME = 'memory_relations' THEN
        -- Supersession can affect either endpoint. An endpoint removed by
        -- a cascading delete is already covered by the memories trigger.
        IF TG_OP = 'UPDATE' THEN
            owners := ARRAY(
                SELECT DISTINCT agent_id FROM memories WHERE id IN (
                    SELECT source_memory_id FROM old_rows UNION ALL
                    SELECT target_memory_id FROM old_rows UNION ALL
                    SELECT source_memory_id FROM new_rows UNION ALL
                    SELECT target_memory_id FROM new_rows
                ) ORDER BY agent_id
            );
        ELSE
            owners := ARRAY(
                SELECT DISTINCT agent_id FROM memories WHERE id IN (
                    SELECT source_memory_id FROM changed_rows UNION ALL
                    SELECT target_memory_id FROM changed_rows
                ) ORDER BY agent_id
            );
        END IF;
    ELSIF TG_OP <> 'UPDATE' THEN
        owners := ARRAY(SELECT DISTINCT agent_id FROM changed_rows ORDER BY agent_id);
    ELSIF TG_TABLE_NAME = 'memory_embeddings' THEN
        owners := ARRAY(
            SELECT agent_id FROM old_rows UNION SELECT agent_id FROM new_rows
            ORDER BY agent_id
        );
    ELSE
        -- Include both owners on reassignments and both sides of an ID change.
        owners := ARRAY(
            SELECT DISTINCT owner.id
            FROM old_rows o FULL JOIN new_rows n USING (id)
            CROSS JOIN LATERAL (VALUES (o.agent_id), (n.agent_id)) AS owner(id)
            WHERE owner.id IS NOT NULL AND
                (o.id IS NULL OR n.id IS NULL OR memro_memory_changed(o, n))
            ORDER BY owner.id
        );
    END IF;

    -- Acquire identity locks in ID order, independent of input order.
    -- A single UPDATE ... WHERE id = ANY(owners) offers no such guarantee.
    FOREACH owner_id IN ARRAY owners LOOP
        UPDATE agent_identities SET memory_revision = gen_random_uuid() WHERE id = owner_id;
    END LOOP;
    RETURN NULL;
END $$;

-- Each transition table covers one operation, even for multi-row writes.
CREATE TRIGGER memro_memory_insert AFTER INSERT ON memories
REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_touch_memory_owners();
CREATE TRIGGER memro_memory_delete AFTER DELETE ON memories
REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_touch_memory_owners();
CREATE TRIGGER memro_memory_update AFTER UPDATE ON memories
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_touch_memory_owners();

CREATE TRIGGER memro_vector_insert AFTER INSERT ON memory_embeddings
REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_touch_memory_owners();
CREATE TRIGGER memro_vector_delete AFTER DELETE ON memory_embeddings
REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_touch_memory_owners();
CREATE TRIGGER memro_vector_update AFTER UPDATE ON memory_embeddings
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_touch_memory_owners();

CREATE TRIGGER memro_relation_insert AFTER INSERT ON memory_relations
REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_touch_memory_owners();
CREATE TRIGGER memro_relation_delete AFTER DELETE ON memory_relations
REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_touch_memory_owners();
CREATE TRIGGER memro_relation_update AFTER UPDATE ON memory_relations
REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION memro_touch_memory_owners();
