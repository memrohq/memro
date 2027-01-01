-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Benchmark only. Never install this as a migration.
-- The visible team memory IDs are independent of the embedding being scanned.
-- PostgreSQL can build this set once instead of costing a lookup per row.
-- Preserve the existing WITH CHECK, owner, bypass and profile restrictions.
ALTER POLICY memro_embedding_scope ON memory_embeddings
    USING (
        current_setting('memro.rls_bypass', true) = 'on'
        OR (
            tenant_id::text = NULLIF(current_setting('memro.tenant_id', true), '')
            AND agent_id = NULLIF(current_setting('memro.agent_id', true), '')
        )
        OR memory_id IN (
            SELECT m.id FROM memories m
            WHERE NULLIF(current_setting('memro.team_id', true), '') IS NOT NULL
              AND m.team_id::text = NULLIF(current_setting('memro.team_id', true), '')
              AND m.memory_type <> 'profile'
        )
    );
