-- Copyright 2026 Memro (https://memro.co), subal@memro.co
-- SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

-- Someone who gave a teammate access to a project can delete their account;
-- the teammate keeps the access.
ALTER TABLE coordination_project_members ALTER COLUMN granted_by DROP NOT NULL;
ALTER TABLE coordination_project_members DROP CONSTRAINT IF EXISTS coordination_project_members_granted_by_fkey;
ALTER TABLE coordination_project_members ADD CONSTRAINT coordination_project_members_granted_by_fkey
    FOREIGN KEY (granted_by) REFERENCES users(id) ON DELETE SET NULL;
