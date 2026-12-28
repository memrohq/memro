-- Row-level security is a second boundary behind the tenant/agent predicates
-- in application queries. FORCE also subjects the table owner to the policies.
ALTER TABLE memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE memories FORCE ROW LEVEL SECURITY;
ALTER TABLE memory_embeddings ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_embeddings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS memro_memory_scope ON memories;
CREATE POLICY memro_memory_scope ON memories
    USING (
        current_setting('memro.rls_bypass', true) = 'on'
        OR (
            tenant_id::text = NULLIF(current_setting('memro.tenant_id', true), '')
            AND agent_id = NULLIF(current_setting('memro.agent_id', true), '')
        )
        OR (
            team_id::text = NULLIF(current_setting('memro.team_id', true), '')
            AND memory_type <> 'profile'
        )
    )
    WITH CHECK (
        current_setting('memro.rls_bypass', true) = 'on'
        OR (
            tenant_id::text = NULLIF(current_setting('memro.tenant_id', true), '')
            AND agent_id = NULLIF(current_setting('memro.agent_id', true), '')
        )
        OR (
            team_id::text = NULLIF(current_setting('memro.team_id', true), '')
            AND memory_type <> 'profile'
        )
    );

DROP POLICY IF EXISTS memro_embedding_scope ON memory_embeddings;
CREATE POLICY memro_embedding_scope ON memory_embeddings
    USING (
        current_setting('memro.rls_bypass', true) = 'on'
        OR (
            tenant_id::text = NULLIF(current_setting('memro.tenant_id', true), '')
            AND agent_id = NULLIF(current_setting('memro.agent_id', true), '')
        )
        OR EXISTS (
            SELECT 1 FROM memories m
            WHERE m.id = memory_id
              AND m.team_id::text = NULLIF(current_setting('memro.team_id', true), '')
              AND m.memory_type <> 'profile'
        )
    )
    WITH CHECK (
        current_setting('memro.rls_bypass', true) = 'on'
        OR (
            tenant_id::text = NULLIF(current_setting('memro.tenant_id', true), '')
            AND agent_id = NULLIF(current_setting('memro.agent_id', true), '')
        )
        OR EXISTS (
            SELECT 1 FROM memories m
            WHERE m.id = memory_id
              AND m.team_id::text = NULLIF(current_setting('memro.team_id', true), '')
              AND m.memory_type <> 'profile'
        )
    );
