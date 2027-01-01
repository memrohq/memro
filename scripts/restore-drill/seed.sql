-- Copyright 2027 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

BEGIN;
INSERT INTO tenants (id, name) VALUES
  ('10000000-0000-4000-8000-000000000001', 'Synthetic store'),
  ('10000000-0000-4000-8000-000000000002', 'Synthetic other');
INSERT INTO agent_identities (id, tenant_id) VALUES
  ('drill-a', '10000000-0000-4000-8000-000000000001'),
  ('drill-b', '10000000-0000-4000-8000-000000000002');

INSERT INTO memories (id, agent_id, tenant_id, content, memory_type, visibility, metadata)
SELECT fixture.id::uuid, a.id, a.tenant_id, fixture.note, 'semantic', 'private',
       jsonb_build_object('fixture', true, 'position', fixture.position)
FROM (VALUES
  ('20000000-0000-4000-8000-000000000001', 'drill-a', 'cart', 1),
  ('20000000-0000-4000-8000-000000000002', 'drill-a', 'refund', 2),
  ('20000000-0000-4000-8000-000000000003', 'drill-a', 'ledger', 3),
  ('20000000-0000-4000-8000-000000000004', 'drill-b', 'other', 4)
) AS fixture(id, agent, note, position)
JOIN agent_identities a ON a.id = fixture.agent;

INSERT INTO memory_embeddings (memory_id, tenant_id, agent_id, model, dims, embedding)
SELECT m.id, m.tenant_id, m.agent_id, v.model, 3, v.embedding::vector
FROM (VALUES
  ('cart',   'drill-v1', '[1,0,0]'),
  ('refund', 'drill-v1', '[0,1,0]'),
  ('ledger', 'drill-v1', '[0,0,1]'),
  ('other',  'drill-v1', '[1,0,0]'),
  ('cart',   'drill-v2', '[0,1,0]')
) AS v(note, model, embedding)
JOIN memories m ON m.content = v.note AND m.agent_id IN ('drill-a', 'drill-b');
-- The service normally builds model-specific indexes outside migrations.
CREATE INDEX drill_embedding_hnsw ON memory_embeddings
  USING hnsw ((embedding::vector(3)) vector_cosine_ops)
  WHERE model = 'drill-v1' AND dims = 3;
COMMIT;
