// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"errors"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

type CoordinationProject struct {
	TenantID      uuid.UUID `json:"tenant_id"`
	RepoID        string    `json:"repo_id"`
	CanonicalRepo string    `json:"canonical_repo"`
	Aliases       []string  `json:"aliases"`
	AliasNames    []string  `json:"-"`
	Sharing       bool      `json:"sharing_enabled"`
	ShareIntents  bool      `json:"share_intents"`
	OwnerUserID   uuid.UUID `json:"owner_user_id"`
}

var ErrProjectCoordinationConflict = errors.New("project registration conflicts with an existing project hold")

func ProjectRepoName(raw string) string {
	raw = strings.TrimSpace(raw)
	if parsed, err := url.Parse(raw); err == nil && parsed.Host != "" {
		raw = parsed.Path
	}
	return strings.TrimSuffix(path.Base(strings.TrimSuffix(raw, "/")), ".git")
}

func NormalizeProjectResource(resource string, project CoordinationProject) string {
	resource = NormalizeResource(resource)
	if resource == "" || strings.HasPrefix(resource, "agents/") || strings.HasPrefix(resource, "inbox/") || strings.HasPrefix(resource, "plans/") {
		return resource
	}
	canonical := ProjectRepoName(project.CanonicalRepo)
	names := append(append([]string(nil), project.AliasNames...), canonical)
	parts := strings.Split(resource, "/")
	for _, name := range names {
		if name == "" {
			continue
		}
		if len(parts) >= 2 && strings.EqualFold(parts[0], name) {
			return canonical + "/" + strings.Join(parts[1:], "/")
		}
		if len(parts) >= 3 && strings.EqualFold(parts[1], name) {
			return canonical + "/" + strings.Join(parts[2:], "/")
		}
	}
	return resource
}

func CoordinationProjectScope(teamID uuid.UUID, repoID string) string {
	return "project:" + teamID.String() + ":" + NormalizeRepoID(repoID)
}

func (s *Store) PutCoordinationProject(ctx context.Context, project CoordinationProject) error {
	project.RepoID = NormalizeRepoID(project.RepoID)
	teamScope := "team:" + project.TenantID.String()
	projectScope := CoordinationProjectScope(project.TenantID, project.RepoID)
	repoIDs := append(append([]string(nil), project.Aliases...), project.RepoID)
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, projectScope); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO coordination_projects
		(tenant_id, repo_id, canonical_repo, aliases, alias_names, sharing_enabled, share_intents, owner_user_id)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
		ON CONFLICT (tenant_id,repo_id) DO UPDATE SET canonical_repo=EXCLUDED.canonical_repo,
		aliases=EXCLUDED.aliases,alias_names=EXCLUDED.alias_names,sharing_enabled=EXCLUDED.sharing_enabled,
		share_intents=EXCLUDED.share_intents,updated_at=NOW()`, project.TenantID,
		project.RepoID, project.CanonicalRepo, project.Aliases, project.AliasNames, project.Sharing, project.ShareIntents, project.OwnerUserID); err != nil {
		return err
	}
	// Move only records that carry a repository identity. Legacy rows without
	// one stay in the team scope until a fresh report establishes their scope.
	leaseRows, err := tx.Query(ctx, `SELECT id,resource FROM coordination_leases WHERE scope_key=$1 AND repo_id=ANY($2::text[]) FOR UPDATE`, teamScope, repoIDs)
	if err != nil {
		return err
	}
	type movedResource struct {
		id       uuid.UUID
		resource string
	}
	var leases []movedResource
	for leaseRows.Next() {
		var row movedResource
		if err := leaseRows.Scan(&row.id, &row.resource); err != nil {
			leaseRows.Close()
			return err
		}
		leases = append(leases, row)
	}
	if err := leaseRows.Err(); err != nil {
		leaseRows.Close()
		return err
	}
	leaseRows.Close()
	for _, row := range leases {
		_, err := tx.Exec(ctx, `UPDATE coordination_leases SET scope_key=$2,repo_id=$3,resource=$4 WHERE id=$1`, row.id, projectScope, project.RepoID, NormalizeProjectResource(row.resource, project))
		if err != nil {
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) && pgErr.Code == "23505" {
				return ErrProjectCoordinationConflict
			}
			return err
		}
	}
	intentRows, err := tx.Query(ctx, `SELECT id,resource FROM coordination_intents WHERE scope_key=$1 AND repo_id=ANY($2::text[]) AND resource NOT LIKE 'inbox/%' FOR UPDATE`, teamScope, repoIDs)
	if err != nil {
		return err
	}
	var intents []movedResource
	for intentRows.Next() {
		var row movedResource
		if err := intentRows.Scan(&row.id, &row.resource); err != nil {
			intentRows.Close()
			return err
		}
		intents = append(intents, row)
	}
	if err := intentRows.Err(); err != nil {
		intentRows.Close()
		return err
	}
	intentRows.Close()
	for _, row := range intents {
		if _, err := tx.Exec(ctx, `UPDATE coordination_intents SET scope_key=$2,repo_id=$3,resource=$4 WHERE id=$1`, row.id, projectScope, project.RepoID, NormalizeProjectResource(row.resource, project)); err != nil {
			return err
		}
	}
	eventRows, err := tx.Query(ctx, `SELECT id,resource FROM coordination_events WHERE scope_key=$1 AND repo_id=ANY($2::text[]) FOR UPDATE`, teamScope, repoIDs)
	if err != nil {
		return err
	}
	type movedEvent struct {
		id       int64
		resource string
	}
	var events []movedEvent
	for eventRows.Next() {
		var row movedEvent
		if err := eventRows.Scan(&row.id, &row.resource); err != nil {
			eventRows.Close()
			return err
		}
		events = append(events, row)
	}
	if err := eventRows.Err(); err != nil {
		eventRows.Close()
		return err
	}
	eventRows.Close()
	for _, row := range events {
		if _, err := tx.Exec(ctx, `UPDATE coordination_events SET scope_key=$2,repo_id=$3,resource=$4 WHERE id=$1`, row.id, projectScope, project.RepoID, NormalizeProjectResource(row.resource, project)); err != nil {
			return err
		}
	}
	rows, err := tx.Query(ctx, `SELECT machine_id,session,parent_session,resource,intent,repo_id,sync_mode,since,updated_at,status
		FROM coordination_presence WHERE scope_key=$1 AND repo_id=ANY($2::text[]) FOR UPDATE`, teamScope, repoIDs)
	if err != nil {
		return err
	}
	type movedPresence struct {
		machine, session, parentSession, resource, intent, repoID, syncMode string
		since, updatedAt                                                    time.Time
		status                                                              []byte
	}
	var moved []movedPresence
	for rows.Next() {
		var p movedPresence
		if err := rows.Scan(&p.machine, &p.session, &p.parentSession, &p.resource, &p.intent, &p.repoID, &p.syncMode, &p.since, &p.updatedAt, &p.status); err != nil {
			rows.Close()
			return err
		}
		moved = append(moved, p)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	if _, err := tx.Exec(ctx, `DELETE FROM coordination_presence WHERE scope_key=$1 AND repo_id=ANY($2::text[])`, teamScope, repoIDs); err != nil {
		return err
	}
	for _, p := range moved {
		p.resource = NormalizeProjectResource(p.resource, project)
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_presence(scope_key,machine_id,session,parent_session,resource,intent,repo_id,sync_mode,since,updated_at,status)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
			ON CONFLICT(scope_key,machine_id,session,resource) DO UPDATE SET intent=EXCLUDED.intent,
			repo_id=EXCLUDED.repo_id,sync_mode=EXCLUDED.sync_mode,since=LEAST(coordination_presence.since,EXCLUDED.since),
			updated_at=GREATEST(coordination_presence.updated_at,EXCLUDED.updated_at),status=EXCLUDED.status`,
			projectScope, p.machine, p.session, p.parentSession, p.resource, p.intent, project.RepoID, p.syncMode, p.since, p.updatedAt, p.status); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_machine_syncs(scope_key,machine_id,updated_at) VALUES($1,$2,$3)
			ON CONFLICT(scope_key,machine_id) DO UPDATE SET updated_at=GREATEST(coordination_machine_syncs.updated_at,EXCLUDED.updated_at)`,
			projectScope, p.machine, p.updatedAt); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func (s *Store) CoordinationProject(ctx context.Context, teamID uuid.UUID, repoID string) (CoordinationProject, bool, error) {
	var project CoordinationProject
	err := s.Pool.QueryRow(ctx, `SELECT tenant_id,repo_id,canonical_repo,aliases,alias_names,sharing_enabled,share_intents,owner_user_id
		FROM coordination_projects WHERE tenant_id=$1 AND (repo_id=$2 OR aliases @> ARRAY[$2]::text[])`, teamID, NormalizeRepoID(repoID)).
		Scan(&project.TenantID, &project.RepoID, &project.CanonicalRepo, &project.Aliases, &project.AliasNames, &project.Sharing, &project.ShareIntents, &project.OwnerUserID)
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
