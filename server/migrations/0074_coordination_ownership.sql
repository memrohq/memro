-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

CREATE TABLE coordination_path_owners (
    tenant_id UUID NOT NULL,
    repo_id TEXT NOT NULL,
    path_prefix TEXT NOT NULL CHECK (path_prefix <> ''),
    owner_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, repo_id, path_prefix),
    FOREIGN KEY (tenant_id, repo_id)
        REFERENCES coordination_projects(tenant_id, repo_id) ON DELETE CASCADE
);

CREATE INDEX idx_coordination_path_owners_owner
    ON coordination_path_owners(tenant_id, owner_user_id);
