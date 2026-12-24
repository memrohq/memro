// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type CoordinationPathOwner struct {
	PathPrefix  string    `json:"path_prefix"`
	OwnerUserID uuid.UUID `json:"owner_user_id"`
	UpdatedAt   time.Time `json:"updated_at"`
}

func (s *Store) CoordinationPathOwners(ctx context.Context, tenantID uuid.UUID, repoID string) ([]CoordinationPathOwner, error) {
	rows, err := s.Pool.Query(ctx, `SELECT o.path_prefix, o.owner_user_id, o.updated_at
		FROM coordination_path_owners o
		JOIN coordination_projects p ON p.tenant_id=o.tenant_id AND p.repo_id=o.repo_id
		WHERE o.tenant_id=$1 AND o.repo_id=$2
		AND (o.owner_user_id=p.owner_user_id OR (p.sharing_enabled AND EXISTS (
			SELECT 1 FROM coordination_project_members m WHERE m.tenant_id=o.tenant_id AND m.repo_id=o.repo_id AND m.user_id=o.owner_user_id)))
		ORDER BY o.path_prefix`, tenantID, NormalizeRepoID(repoID))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	owners := []CoordinationPathOwner{}
	for rows.Next() {
		var owner CoordinationPathOwner
		if err := rows.Scan(&owner.PathPrefix, &owner.OwnerUserID, &owner.UpdatedAt); err != nil {
			return nil, err
		}
		owners = append(owners, owner)
	}
	return owners, rows.Err()
}

func (s *Store) CoordinationPathOwner(ctx context.Context, tenantID uuid.UUID, repoID, resource string) (*CoordinationPathOwner, error) {
	var owner CoordinationPathOwner
	err := s.Pool.QueryRow(ctx, `SELECT o.path_prefix, o.owner_user_id, o.updated_at
		FROM coordination_path_owners o
		JOIN coordination_projects p ON p.tenant_id=o.tenant_id AND p.repo_id=o.repo_id
		WHERE o.tenant_id=$1 AND o.repo_id=$2
		AND (o.owner_user_id=p.owner_user_id OR (p.sharing_enabled AND EXISTS (
			SELECT 1 FROM coordination_project_members m WHERE m.tenant_id=o.tenant_id AND m.repo_id=o.repo_id AND m.user_id=o.owner_user_id)))
		AND ($3=o.path_prefix OR left($3,length(o.path_prefix)+1)=o.path_prefix||'/')
		ORDER BY length(o.path_prefix) DESC, o.path_prefix
		LIMIT 1`, tenantID, NormalizeRepoID(repoID), strings.Trim(resource, "/")).Scan(&owner.PathPrefix, &owner.OwnerUserID, &owner.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &owner, nil
}

func (s *Store) PutCoordinationPathOwner(ctx context.Context, tenantID uuid.UUID, repoID, pathPrefix string, ownerID, updatedBy uuid.UUID) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO coordination_path_owners(tenant_id,repo_id,path_prefix,owner_user_id,updated_by)
		VALUES($1,$2,$3,$4,$5)
		ON CONFLICT(tenant_id,repo_id,path_prefix) DO UPDATE SET owner_user_id=EXCLUDED.owner_user_id,
		updated_by=EXCLUDED.updated_by,updated_at=NOW()`, tenantID, NormalizeRepoID(repoID), pathPrefix, ownerID, updatedBy)
	return err
}

func (s *Store) DeleteCoordinationPathOwner(ctx context.Context, tenantID uuid.UUID, repoID, pathPrefix string) error {
	_, err := s.Pool.Exec(ctx, `DELETE FROM coordination_path_owners WHERE tenant_id=$1 AND repo_id=$2 AND path_prefix=$3`, tenantID, NormalizeRepoID(repoID), pathPrefix)
	return err
}
