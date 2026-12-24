-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

CREATE TABLE coordination_projects (
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    repo_id TEXT NOT NULL CHECK (repo_id ~ '^[0-9a-f]{64}$'),
    canonical_repo TEXT NOT NULL,
    aliases TEXT[] NOT NULL DEFAULT '{}',
    sharing_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    share_intents BOOLEAN NOT NULL DEFAULT FALSE,
    owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, repo_id)
);

CREATE INDEX idx_coordination_projects_aliases
    ON coordination_projects USING GIN (aliases);

CREATE TABLE coordination_project_members (
    tenant_id UUID NOT NULL,
    repo_id TEXT NOT NULL,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    granted_by UUID NOT NULL REFERENCES users(id),
    granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, repo_id, user_id),
    FOREIGN KEY (tenant_id, repo_id)
        REFERENCES coordination_projects(tenant_id, repo_id) ON DELETE CASCADE
);
