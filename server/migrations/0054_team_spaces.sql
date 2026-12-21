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
