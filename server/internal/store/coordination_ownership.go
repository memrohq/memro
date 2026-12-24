// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type CoordinationPathOwner struct {
	PathPrefix   string                          `json:"path_prefix"`
	OwnerUserID  uuid.UUID                       `json:"owner_user_id"`
	UpdatedAt    time.Time                       `json:"updated_at"`
	Availability *CoordinationPersonAvailability `json:"availability,omitempty"`
}

func scanCoordinationPathOwner(row pgx.Row) (*CoordinationPathOwner, error) {
	var owner CoordinationPathOwner
	var timezone *string
	var raw []byte
	var away *bool
	var awayUntil *time.Time
	var awayMessage *string
	var availabilityUpdatedAt *time.Time
	err := row.Scan(&owner.PathPrefix, &owner.OwnerUserID, &owner.UpdatedAt, &timezone, &raw, &away, &awayUntil, &awayMessage, &availabilityUpdatedAt)
	if err != nil {
		return nil, err
	}
	if timezone != nil {
		availability := &CoordinationPersonAvailability{UserID: owner.OwnerUserID, Timezone: *timezone, AwayUntil: awayUntil}
		if len(raw) > 0 {
			if err := json.Unmarshal(raw, &availability.WorkingHours); err != nil {
				return nil, err
			}
		}
		if availability.WorkingHours == nil {
			availability.WorkingHours = WorkingHours{}
		}
		if away != nil {
			availability.Away = *away
		}
		if awayMessage != nil {
			availability.AwayMessage = *awayMessage
		}
		if availabilityUpdatedAt != nil {
			availability.UpdatedAt = *availabilityUpdatedAt
		}
		owner.Availability = availability
	}
	return &owner, nil
}

func (s *Store) CoordinationPathOwners(ctx context.Context, tenantID uuid.UUID, repoID string) ([]CoordinationPathOwner, error) {
	rows, err := s.Pool.Query(ctx, `SELECT o.path_prefix, o.owner_user_id, o.updated_at,
		a.timezone,a.working_hours,a.away,a.away_until,a.away_message,a.updated_at
		FROM coordination_path_owners o
		JOIN coordination_projects p ON p.tenant_id=o.tenant_id AND p.repo_id=o.repo_id
		LEFT JOIN coordination_person_availability a ON a.tenant_id=o.tenant_id AND a.user_id=o.owner_user_id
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
		owner, err := scanCoordinationPathOwner(rows)
		if err != nil {
			return nil, err
		}
		owners = append(owners, *owner)
	}
	return owners, rows.Err()
}

func (s *Store) CoordinationPathOwner(ctx context.Context, tenantID uuid.UUID, repoID, resource string) (*CoordinationPathOwner, error) {
	owner, err := scanCoordinationPathOwner(s.Pool.QueryRow(ctx, `SELECT o.path_prefix, o.owner_user_id, o.updated_at,
		a.timezone,a.working_hours,a.away,a.away_until,a.away_message,a.updated_at
		FROM coordination_path_owners o
		JOIN coordination_projects p ON p.tenant_id=o.tenant_id AND p.repo_id=o.repo_id
		LEFT JOIN coordination_person_availability a ON a.tenant_id=o.tenant_id AND a.user_id=o.owner_user_id
		WHERE o.tenant_id=$1 AND o.repo_id=$2
		AND (o.owner_user_id=p.owner_user_id OR (p.sharing_enabled AND EXISTS (
			SELECT 1 FROM coordination_project_members m WHERE m.tenant_id=o.tenant_id AND m.repo_id=o.repo_id AND m.user_id=o.owner_user_id)))
		AND ($3=o.path_prefix OR left($3,length(o.path_prefix)+1)=o.path_prefix||'/')
		ORDER BY length(o.path_prefix) DESC, o.path_prefix
		LIMIT 1`, tenantID, NormalizeRepoID(repoID), strings.Trim(resource, "/")))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return owner, nil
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

// CoordinationCodeownerOwnerMap maps exact member email addresses and active
// GitHub connector logins to project-access user IDs. A key may name multiple
// people; callers must treat it as ambiguous rather than pick one.
func (s *Store) CoordinationCodeownerOwnerMap(ctx context.Context, project CoordinationProject) (map[string][]uuid.UUID, error) {
	rows, err := s.Pool.Query(ctx, `SELECT DISTINCT u.id, lower(u.email), lower(c.external_user_name)
		FROM coordination_projects p
		JOIN (
			SELECT owner_user_id AS user_id FROM coordination_projects WHERE tenant_id=$1 AND repo_id=$2
			UNION
			SELECT m.user_id FROM coordination_project_members m JOIN coordination_projects p2
				ON p2.tenant_id=m.tenant_id AND p2.repo_id=m.repo_id
				WHERE m.tenant_id=$1 AND m.repo_id=$2 AND p2.sharing_enabled
		) members ON TRUE
		JOIN users u ON u.id=members.user_id
		LEFT JOIN agent_identities a ON a.user_id=u.id
		LEFT JOIN connector_connections c ON c.agent_id=a.id AND c.provider='github' AND c.status='active'
		WHERE p.tenant_id=$1 AND p.repo_id=$2`, project.TenantID, project.RepoID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	owners := map[string][]uuid.UUID{}
	seen := map[string]map[uuid.UUID]bool{}
	add := func(key string, id uuid.UUID) {
		if key == "" {
			return
		}
		if seen[key] == nil {
			seen[key] = map[uuid.UUID]bool{}
		}
		if !seen[key][id] {
			seen[key][id] = true
			owners[key] = append(owners[key], id)
		}
	}
	for rows.Next() {
		var id uuid.UUID
		var email string
		var githubLogin *string
		if err := rows.Scan(&id, &email, &githubLogin); err != nil {
			return nil, err
		}
		add("email:"+strings.ToLower(strings.TrimSpace(email)), id)
		if githubLogin != nil {
			add("handle:"+strings.TrimPrefix(strings.ToLower(strings.TrimSpace(*githubLogin)), "@"), id)
		}
	}
	return owners, rows.Err()
}

func (s *Store) ImportCoordinationPathOwners(ctx context.Context, tenantID uuid.UUID, repoID string, owners map[string]uuid.UUID, updatedBy uuid.UUID) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for prefix, ownerID := range owners {
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_path_owners(tenant_id,repo_id,path_prefix,owner_user_id,updated_by)
			VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,repo_id,path_prefix) DO UPDATE SET
			owner_user_id=EXCLUDED.owner_user_id,updated_by=EXCLUDED.updated_by,updated_at=NOW()`, tenantID, NormalizeRepoID(repoID), prefix, ownerID, updatedBy); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}
