// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type CoordinationProject struct {
	TenantID      uuid.UUID `json:"tenant_id"`
	RepoID        string    `json:"repo_id"`
	CanonicalRepo string    `json:"canonical_repo"`
	Aliases       []string  `json:"aliases"`
	Sharing       bool      `json:"sharing_enabled"`
	ShareIntents  bool      `json:"share_intents"`
	OwnerUserID   uuid.UUID `json:"owner_user_id"`
}

func CoordinationProjectScope(teamID uuid.UUID, repoID string) string {
	return "project:" + teamID.String() + ":" + NormalizeRepoID(repoID)
}

func (s *Store) PutCoordinationProject(ctx context.Context, project CoordinationProject) error {
	project.RepoID = NormalizeRepoID(project.RepoID)
	_, err := s.Pool.Exec(ctx, `INSERT INTO coordination_projects
		(tenant_id, repo_id, canonical_repo, aliases, sharing_enabled, share_intents, owner_user_id)
		VALUES ($1,$2,$3,$4,$5,$6,$7)
		ON CONFLICT (tenant_id,repo_id) DO UPDATE SET canonical_repo=EXCLUDED.canonical_repo,
		aliases=EXCLUDED.aliases,sharing_enabled=EXCLUDED.sharing_enabled,
		share_intents=EXCLUDED.share_intents,updated_at=NOW()`, project.TenantID,
		project.RepoID, project.CanonicalRepo, project.Aliases, project.Sharing, project.ShareIntents, project.OwnerUserID)
	return err
}

func (s *Store) CoordinationProject(ctx context.Context, teamID uuid.UUID, repoID string) (CoordinationProject, bool, error) {
	var project CoordinationProject
	err := s.Pool.QueryRow(ctx, `SELECT tenant_id,repo_id,canonical_repo,aliases,sharing_enabled,share_intents,owner_user_id
		FROM coordination_projects WHERE tenant_id=$1 AND (repo_id=$2 OR aliases @> ARRAY[$2]::text[])`, teamID, NormalizeRepoID(repoID)).
		Scan(&project.TenantID, &project.RepoID, &project.CanonicalRepo, &project.Aliases, &project.Sharing, &project.ShareIntents, &project.OwnerUserID)
	if errors.Is(err, pgx.ErrNoRows) {
		return CoordinationProject{}, false, nil
	}
	return project, err == nil, err
}

func (s *Store) CoordinationProjectMember(ctx context.Context, project CoordinationProject, userID uuid.UUID) (bool, error) {
	if project.OwnerUserID == userID {
		return true, nil
	}
	if !project.Sharing {
		return false, nil
	}
	var allowed bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM coordination_project_members
		WHERE tenant_id=$1 AND repo_id=$2 AND user_id=$3)`, project.TenantID, project.RepoID, userID).Scan(&allowed)
	return allowed, err
}

func (s *Store) SetCoordinationProjectMember(ctx context.Context, project CoordinationProject, userID, grantedBy uuid.UUID, allowed bool) error {
	if allowed {
		_, err := s.Pool.Exec(ctx, `INSERT INTO coordination_project_members(tenant_id,repo_id,user_id,granted_by)
			VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,repo_id,user_id) DO UPDATE SET granted_by=EXCLUDED.granted_by,granted_at=NOW()`,
			project.TenantID, project.RepoID, userID, grantedBy)
		return err
	}
	_, err := s.Pool.Exec(ctx, `DELETE FROM coordination_project_members WHERE tenant_id=$1 AND repo_id=$2 AND user_id=$3`, project.TenantID, project.RepoID, userID)
	return err
}
