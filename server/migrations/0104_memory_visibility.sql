-- An archive contains the entire note, even after sharing is undone. A
-- team scope alone must never authorize reading or restoring its contents.
ALTER TABLE memory_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory_archive FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_policy
        WHERE polrelid = 'memory_archive'::regclass AND polname = 'memro_archive_owner'
    ) THEN
        -- For ALL, PostgreSQL also applies USING to proposed rows (WITH CHECK).
        CREATE POLICY memro_archive_owner ON memory_archive FOR ALL
            USING (
                tenant_id::text = NULLIF(current_setting('memro.tenant_id', true), '')
                AND agent_id = NULLIF(current_setting('memro.agent_id', true), '')
            );
    END IF;
END $$;

-- Apply the caller's memories policies at every step of the version chain.
ALTER VIEW memory_current_version SET (security_invoker = true);
