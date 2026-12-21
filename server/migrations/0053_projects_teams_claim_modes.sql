-- Squashed on 2026-12-22, before any of it reached production, from the former
-- 0053_memory_project, 0054_team_spaces, 0055_claim_modes and 0056_device_code_team.
-- 0054-0056 are retired (embed_test.go). A database that applied the old 0053 alone
-- (a dev database built from main between 2026-12-12 and 2026-12-22) skips this file:
-- run it once by hand there. Every statement is idempotent.

-- --- formerly 0053_memory_project.sql
-- Project-scoped memory (ADR 0044). NULL is global: found in every project, and
-- what every memory saved before this migration is until the backfill assigns it.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS project_id TEXT;
CREATE INDEX IF NOT EXISTS idx_memories_agent_project ON memories (agent_id, project_id);

-- --- formerly 0054_team_spaces.sql
-- Team spaces (ADR 0045). Every column is nullable or defaulted and every index
-- is new, so this is safe to apply live; old code ignores all of it.

-- A key made for a team acts in it while its person is a member.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS team_id UUID REFERENCES tenants(id) ON DELETE CASCADE;

-- A memory a team key saved; the team's sharing policy decides who reads it.
ALTER TABLE memories ADD COLUMN IF NOT EXISTS team_id UUID;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS topics TEXT[];
CREATE INDEX IF NOT EXISTS idx_memories_team_project ON memories (team_id, project_id) WHERE team_id IS NOT NULL;

-- What a team shares: listed projects (or every project), listed topics, or all memory.
CREATE TABLE IF NOT EXISTS team_sharing (
    tenant_id    UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
    mode         TEXT NOT NULL DEFAULT 'projects' CHECK (mode IN ('projects', 'topics', 'all')),
    all_projects BOOLEAN NOT NULL DEFAULT false,
    projects     TEXT[] NOT NULL DEFAULT '{}',
    topics       TEXT[] NOT NULL DEFAULT '{}',
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- "member": a developer whose agents use the team's memory and coordination.
ALTER TABLE tenant_members DROP CONSTRAINT IF EXISTS tenant_members_role_check;
ALTER TABLE tenant_members ADD CONSTRAINT tenant_members_role_check
    CHECK (role IN ('owner', 'admin', 'member', 'billing', 'viewer'));
ALTER TABLE tenant_invites DROP CONSTRAINT IF EXISTS tenant_invites_role_check;
ALTER TABLE tenant_invites ADD CONSTRAINT tenant_invites_role_check
    CHECK (role IN ('owner', 'admin', 'member', 'billing', 'viewer'));

-- --- formerly 0055_claim_modes.sql
-- Claim modes (ADR 0047): an exclusive claim stays a lease; shared and advisory
-- holds are intents tagged with their mode. NULL is an ordinary intent or inbox
-- message. Nullable, so this is safe to apply live.
ALTER TABLE coordination_intents ADD COLUMN IF NOT EXISTS mode TEXT
    CHECK (mode IS NULL OR mode IN ('shared', 'advisory'));
CREATE INDEX IF NOT EXISTS idx_coordination_intents_holds
    ON coordination_intents (scope_key, resource) WHERE mode IS NOT NULL;

-- --- formerly 0056_device_code_team.sql
-- Connecting a tool can make a team key (ADR 0045): the team chosen when the
-- device code is approved. Nullable, so this is safe to apply live.
ALTER TABLE device_codes ADD COLUMN IF NOT EXISTS team_id UUID REFERENCES tenants(id) ON DELETE SET NULL;
