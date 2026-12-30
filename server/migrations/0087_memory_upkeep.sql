-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Coalesce changes by memory. No content or vectors are copied into the queue.
CREATE TABLE memory_upkeep (
    memory_id uuid PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
    tenant_id uuid NOT NULL,
    agent_id text NOT NULL,
    generation uuid NOT NULL DEFAULT gen_random_uuid(),
    queued_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX memory_upkeep_owner ON memory_upkeep (tenant_id, agent_id, queued_at, memory_id);

CREATE FUNCTION memro_queue_upkeep() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE mid uuid;
BEGIN
    IF TG_TABLE_NAME = 'memory_embeddings' THEN
        mid := NEW.memory_id;
    ELSE
        mid := NEW.id;
    END IF;
    INSERT INTO memory_upkeep(memory_id,tenant_id,agent_id)
    VALUES (mid,NEW.tenant_id,NEW.agent_id)
    ON CONFLICT (memory_id) DO UPDATE SET tenant_id=excluded.tenant_id,
        agent_id=excluded.agent_id, generation=excluded.generation;
    RETURN NULL;
END $$;

-- Reads update access_count and last_accessed_at. Neither is a fact change.
CREATE TRIGGER queue_memory_upkeep AFTER INSERT OR UPDATE OF
    content, project_id, team_id, memory_type, valid_from, valid_until, fact_status,
    event_date, document_date, agent_id, tenant_id, entity_tags ON memories
    FOR EACH ROW EXECUTE FUNCTION memro_queue_upkeep();
CREATE TRIGGER queue_vector_upkeep AFTER INSERT OR UPDATE OF embedding, model, dims
    ON memory_embeddings FOR EACH ROW EXECUTE FUNCTION memro_queue_upkeep();
