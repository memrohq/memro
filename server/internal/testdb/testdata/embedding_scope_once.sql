-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Benchmark only, rolled back by the fixture. Let PostgreSQL evaluate
-- request settings in InitPlans. Keep the correlated team check and
-- both WITH CHECK expressions from 0095 unchanged.

ALTER POLICY memro_memory_scope ON memories
    USING (
        (SELECT current_setting('memro.rls_bypass', true)) = 'on'
        OR (
            tenant_id::text = NULLIF((SELECT current_setting('memro.tenant_id', true)), '')
            AND agent_id = NULLIF((SELECT current_setting('memro.agent_id', true)), '')
        )
        OR (
            team_id::text = NULLIF((SELECT current_setting('memro.team_id', true)), '')
            AND memory_type <> 'profile'
        )
    );

ALTER POLICY memro_embedding_scope ON memory_embeddings
    USING (
        (SELECT current_setting('memro.rls_bypass', true)) = 'on'
        OR (
            tenant_id::text = NULLIF((SELECT current_setting('memro.tenant_id', true)), '')
            AND agent_id = NULLIF((SELECT current_setting('memro.agent_id', true)), '')
        )
        OR EXISTS (
            SELECT 1 FROM memories m
            WHERE m.id = memory_id
              AND m.team_id::text = NULLIF((SELECT current_setting('memro.team_id', true)), '')
              AND m.memory_type <> 'profile'
        )
    );
