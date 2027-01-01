-- Copyright 2027 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

WITH probes (n, agent, model, query_vector) AS (VALUES
  (1, 'drill-a', 'drill-v1', '[1,0,0]'::vector),
  (2, 'drill-a', 'drill-v1', '[0,1,0]'::vector),
  (3, 'drill-a', 'drill-v1', '[0,0,1]'::vector),
  (4, 'drill-b', 'drill-v1', '[1,0,0]'::vector),
  (5, 'drill-a', 'drill-v2', '[0,1,0]'::vector)
), results AS (
  SELECT p.n, (
    SELECT m.content
    FROM memory_embeddings e
    JOIN memories m ON m.id = e.memory_id AND m.tenant_id = e.tenant_id AND m.agent_id = e.agent_id
    WHERE e.agent_id = p.agent AND e.model = p.model AND e.dims = 3
      AND e.tenant_id = (SELECT tenant_id FROM agent_identities WHERE id = p.agent)
    ORDER BY e.embedding <=> p.query_vector, e.memory_id
    LIMIT 1
  ) AS hit FROM probes p
)
SELECT json_build_object(
  'migrations', (SELECT json_agg(name ORDER BY version) FROM schema_migrations),
  'counts', json_build_array(
    (SELECT count(*) FROM tenants WHERE name IN ('Synthetic store', 'Synthetic other')),
    (SELECT count(*) FROM agent_identities WHERE id IN ('drill-a', 'drill-b')),
    (SELECT count(*) FROM memories WHERE agent_id IN ('drill-a', 'drill-b')),
    (SELECT count(*) FROM memory_embeddings WHERE agent_id IN ('drill-a', 'drill-b'))),
  'nearest', (SELECT json_agg(hit ORDER BY n) FROM results),
  'indexes', (SELECT json_agg(json_build_array(schemaname, tablename, indexname, indexdef)
                              ORDER BY schemaname, tablename, indexname)
              FROM pg_indexes
              WHERE schemaname !~ '^pg_' AND schemaname <> 'information_schema'),
  'foreign_key', EXISTS (SELECT FROM pg_constraint WHERE conname = 'memories_agent_tenant_fk'
                         AND conrelid = 'memories'::regclass AND contype = 'f'),
  'records', (SELECT json_agg(json_build_array(m.id, m.agent_id, m.tenant_id, m.content,
                       m.metadata, m.visibility, e.model, e.dims, e.embedding::text)
                       ORDER BY m.id, e.model)
              FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id
              WHERE m.agent_id IN ('drill-a', 'drill-b'))
);
