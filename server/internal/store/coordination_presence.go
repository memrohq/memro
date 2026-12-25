// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/metrics"
)

// PresenceFresh is how long a machine's last sync counts; its coordinator
// syncs at least every 10 s.
const PresenceFresh = 30 * time.Second

// Presence is one claim a machine's local coordinator holds (ADR 0038).
type Presence struct {
	Machine       string          `json:"machine"`
	Session       string          `json:"session"`
	ParentSession string          `json:"parent_session,omitempty"`
	Resource      string          `json:"resource"`
	Intent        string          `json:"intent"`
	RepoID        string          `json:"repo_id"`
	RepoName      string          `json:"repo_name,omitempty"`
	SyncMode      string          `json:"sync_mode"`
	Since         time.Time       `json:"since"`
	UpdatedAt     time.Time       `json:"updated_at"`
	Status        json.RawMessage `json:"status,omitempty"`
}

// ReplacePresence makes rows the whole of what a machine holds now.
func (s *Store) ReplacePresence(ctx context.Context, scopeKey, machine string, rows []Presence, userIDs ...*uuid.UUID) error {
	machine = NormalizeMachineID(machine)
	var userID *uuid.UUID
	if len(userIDs) > 0 {
		userID = userIDs[0]
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `DELETE FROM coordination_presence WHERE scope_key = $1 AND machine_id = $2`, scopeKey, machine); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO coordination_machine_syncs(scope_key, machine_id, updated_at, user_id)
		VALUES ($1, $2, NOW(), $3) ON CONFLICT (scope_key, machine_id) DO UPDATE SET updated_at=NOW(), user_id=EXCLUDED.user_id`, scopeKey, machine, userID); err != nil {
		return err
	}
	if len(rows) > 0 {
		sessions, parents, resources, intents, repos, modes, since, statuses := make([]string, len(rows)), make([]string, len(rows)), make([]string, len(rows)), make([]string, len(rows)), make([]string, len(rows)), make([]string, len(rows)), make([]time.Time, len(rows)), make([]string, len(rows))
		for i, r := range rows {
			sessions[i], parents[i], resources[i], intents[i], since[i] = sessionOrDefault(r.Session), strings.TrimSpace(r.ParentSession), NormalizeResourceForRepo(r.Resource, r.RepoID, r.RepoName), r.Intent, r.Since
			repos[i], modes[i] = NormalizeRepoID(r.RepoID), r.SyncMode
			if json.Valid(r.Status) {
				statuses[i] = string(r.Status)
			} else {
				statuses[i] = "{}"
			}
			if modes[i] != "fast" {
				modes[i] = "batch"
			}
			if since[i].IsZero() {
				since[i] = time.Now()
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_presence (scope_key, machine_id, session, parent_session, resource, intent, repo_id, sync_mode, since, status)
			SELECT $1, $2, s, parent, r, i, repo, mode, t, st::jsonb FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::timestamptz[], $10::text[]) AS u(s, parent, r, i, repo, mode, t, st)
			ON CONFLICT (scope_key, machine_id, session, resource) DO UPDATE SET parent_session=EXCLUDED.parent_session, intent=EXCLUDED.intent, repo_id=EXCLUDED.repo_id, sync_mode=EXCLUDED.sync_mode, since=EXCLUDED.since, status=EXCLUDED.status, updated_at=NOW()`, scopeKey, machine, sessions, parents, resources, intents, repos, modes, since, statuses); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	metrics.CoordinationMachineSyncs.Inc()
	return nil
}

// ReplacePresenceInScopes atomically replaces one machine's team and project
// presence snapshot while retaining the team heartbeat used by command runners.
func (s *Store) ReplacePresenceInScopes(ctx context.Context, teamScope, machine string, scopedRows map[string][]Presence, projectScopes []string, userIDs ...*uuid.UUID) error {
	machine = NormalizeMachineID(machine)
	var userID *uuid.UUID
	if len(userIDs) > 0 {
		userID = userIDs[0]
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	projectPrefix := strings.TrimPrefix(teamScope, "team:")
	projectPrefix = "project:" + projectPrefix + ":"
	if _, err := tx.Exec(ctx, `DELETE FROM coordination_presence WHERE machine_id=$1 AND
		(scope_key=$2 OR left(scope_key,length($3))=$3)`, machine, teamScope, projectPrefix); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM coordination_machine_syncs WHERE machine_id=$1
		AND left(scope_key,length($2))=$2 AND NOT(scope_key=ANY($3::text[]))`, machine, projectPrefix, projectScopes); err != nil {
		return err
	}
	now := time.Now()
	for _, scope := range append([]string{teamScope}, projectScopes...) {
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_machine_syncs(scope_key,machine_id,updated_at,user_id) VALUES($1,$2,$3,$4)
			ON CONFLICT(scope_key,machine_id) DO UPDATE SET updated_at=EXCLUDED.updated_at,user_id=EXCLUDED.user_id`, scope, machine, now, userID); err != nil {
			return err
		}
	}
	for scope, rows := range scopedRows {
		if len(rows) == 0 {
			continue
		}
		sessions, parents, resources, intents := make([]string, len(rows)), make([]string, len(rows)), make([]string, len(rows)), make([]string, len(rows))
		repos, modes, since, statuses := make([]string, len(rows)), make([]string, len(rows)), make([]time.Time, len(rows)), make([]string, len(rows))
		for i, row := range rows {
			sessions[i], parents[i] = sessionOrDefault(row.Session), strings.TrimSpace(row.ParentSession)
			resources[i] = NormalizeResourceForRepo(row.Resource, row.RepoID, row.RepoName)
			intents[i], repos[i], modes[i], since[i] = row.Intent, NormalizeRepoID(row.RepoID), row.SyncMode, row.Since
			if modes[i] != "fast" {
				modes[i] = "batch"
			}
			if since[i].IsZero() {
				since[i] = now
			}
			if json.Valid(row.Status) {
				statuses[i] = string(row.Status)
			} else {
				statuses[i] = "{}"
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_presence(scope_key,machine_id,session,parent_session,resource,intent,repo_id,sync_mode,since,status)
			SELECT $1,$2,s,parent,r,i,repo,mode,t,st::jsonb FROM unnest($3::text[],$4::text[],$5::text[],$6::text[],$7::text[],$8::text[],$9::timestamptz[],$10::text[])
			AS u(s,parent,r,i,repo,mode,t,st)`, scope, machine, sessions, parents, resources, intents, repos, modes, since, statuses); err != nil {
			return err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	metrics.CoordinationMachineSyncs.Inc()
	return nil
}

// RecordAgentHistory keeps local-coordinator terminal cards after their live presence is removed.
func (s *Store) RecordAgentHistory(ctx context.Context, scopeKey, agentID string, rows []Presence) error {
	for _, row := range rows {
		if !strings.HasPrefix(row.Resource, "agents/") || !json.Valid(row.Status) {
			continue
		}
		var state string
		if err := json.Unmarshal(row.Status, &struct {
			State *string `json:"state"`
		}{State: &state}); err != nil {
			continue
		}
		if state != "finished" && state != "stopped" && state != "crashed" {
			continue
		}
		resource := NormalizeResourceForRepo(row.Resource, row.RepoID, row.RepoName)
		intent := row.Intent
		if intent == "" {
			intent = state
		}
		releaseStatus := "completed"
		if state == "stopped" || state == "crashed" {
			releaseStatus = "abandoned"
		}
		tag, err := s.Pool.Exec(ctx, `UPDATE coordination_leases SET intent=$4, status=$5::jsonb, heartbeat_at=NOW(), released_at=NOW(), release_status=$6
			WHERE scope_key=$1 AND resource=$2 AND holder_session=$3 AND released_at > NOW()-INTERVAL '7 days'`, scopeKey, resource, row.Session, intent, string(row.Status), releaseStatus)
		if err != nil {
			return err
		}
		if tag.RowsAffected() > 0 {
			continue
		}
		since := row.Since
		if since.IsZero() {
			since = time.Now()
		}
		if _, err := s.Pool.Exec(ctx, `INSERT INTO coordination_leases (id, scope_key, resource, holder_agent_id, holder_session, intent, created_at, heartbeat_at, expires_at, released_at, release_status, status, repo_id)
			VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW(), NOW(), $8, $9::jsonb, $10)
			ON CONFLICT DO NOTHING`, uuid.New(), scopeKey, resource, agentID, row.Session, intent, since, releaseStatus, string(row.Status), NormalizeRepoID(row.RepoID)); err != nil {
			return err
		}
	}
	return nil
}

// LastPresenceSync tells sync reconciliation whether this machine was absent
// long enough for overlapping edits to have happened without shared presence.
func (s *Store) LastPresenceSync(ctx context.Context, scopeKey, machine string) (time.Time, bool, error) {
	machine = NormalizeMachineID(machine)
	var last time.Time
	var found bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM coordination_machine_syncs WHERE scope_key=$1 AND machine_id=$2), COALESCE((SELECT updated_at FROM coordination_machine_syncs WHERE scope_key=$1 AND machine_id=$2), NOW())`, scopeKey, machine).Scan(&found, &last)
	if err != nil {
		return time.Time{}, false, err
	}
	return last, found, nil
}

// FreshPresence lists what machines other than `except` hold, from syncs in
// the last PresenceFresh. except "" lists every machine.
func (s *Store) FreshPresence(ctx context.Context, scopeKey, except string) ([]Presence, error) {
	except = NormalizeMachineID(except)
	rows, err := s.Pool.Query(ctx, `SELECT machine_id, session, parent_session, resource, intent, repo_id, sync_mode, since, updated_at, status
		FROM coordination_presence
		WHERE scope_key = $1 AND machine_id <> $2 AND updated_at > NOW() - $3::interval
		ORDER BY resource`, scopeKey, except, PresenceFresh)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Presence{}
	for rows.Next() {
		var p Presence
		if err := rows.Scan(&p.Machine, &p.Session, &p.ParentSession, &p.Resource, &p.Intent, &p.RepoID, &p.SyncMode, &p.Since, &p.UpdatedAt, &p.Status); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// ExpireOrphanedHelpers removes helper presence when its parent is terminal or
// no longer has a fresh presence/lease. The returned rows become finished
// history cards through RecordAgentHistory.
func (s *Store) ExpireOrphanedHelpers(ctx context.Context, scopeKey string, endedParents []string) ([]Presence, error) {
	rows, err := s.Pool.Query(ctx, `DELETE FROM coordination_presence child
		WHERE child.scope_key=$1 AND child.parent_session<>'' AND (
			child.parent_session=ANY($2::text[]) OR (
				NOT EXISTS (SELECT 1 FROM coordination_presence parent
					WHERE parent.scope_key=child.scope_key AND parent.session=child.parent_session
					AND parent.updated_at>NOW()-$3::interval)
				AND NOT EXISTS (SELECT 1 FROM coordination_leases parent
					WHERE parent.scope_key=child.scope_key AND parent.holder_session=child.parent_session
					AND parent.released_at IS NULL AND parent.expires_at>NOW())
				AND (
					EXISTS (SELECT 1 FROM coordination_presence seen
						WHERE seen.scope_key=child.scope_key AND seen.session=child.parent_session
						AND seen.updated_at<=NOW()-$3::interval)
					OR EXISTS (SELECT 1 FROM coordination_leases seen
						WHERE seen.scope_key=child.scope_key AND seen.holder_session=child.parent_session
						AND (seen.released_at IS NOT NULL OR seen.expires_at<=NOW()))
					OR (
						NOT EXISTS (SELECT 1 FROM coordination_presence seen
							WHERE seen.scope_key=child.scope_key AND seen.session=child.parent_session)
						AND NOT EXISTS (SELECT 1 FROM coordination_leases seen
							WHERE seen.scope_key=child.scope_key AND seen.holder_session=child.parent_session)
						AND child.since<NOW()-(2*$3::interval)
					)
				)
			)
		)
		RETURNING child.machine_id,child.session,child.parent_session,child.resource,child.intent,child.repo_id,child.sync_mode,child.since,child.updated_at`,
		scopeKey, endedParents, PresenceFresh)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	expired := []Presence{}
	for rows.Next() {
		var p Presence
		if err := rows.Scan(&p.Machine, &p.Session, &p.ParentSession, &p.Resource, &p.Intent, &p.RepoID, &p.SyncMode, &p.Since, &p.UpdatedAt); err != nil {
			return nil, err
		}
		p.Intent = "parent finished or became stale"
		p.Status = json.RawMessage(`{"state":"finished","finish_reason":"parent_finished_or_stale"}`)
		expired = append(expired, p)
	}
	return expired, rows.Err()
}

// PresenceOverlapping lists fresh presence on resource, a folder holding it,
// or a path inside it, from sessions other than session.
func (s *Store) PresenceOverlapping(ctx context.Context, scopeKey, resource, session string, repoIDs ...string) ([]Presence, error) {
	repoID := ""
	repoName := ""
	if len(repoIDs) > 0 {
		repoID = repoIDs[0]
	}
	if len(repoIDs) > 1 {
		repoName = repoIDs[1]
	}
	resource = NormalizeResourceForRepo(resource, repoID, repoName)
	rows, err := s.Pool.Query(ctx, `SELECT machine_id, session, parent_session, resource, intent, repo_id, sync_mode, since, updated_at, status
		FROM coordination_presence
		WHERE scope_key = $1 AND updated_at > NOW() - $2::interval AND session <> $3
		ORDER BY updated_at DESC LIMIT 5000`, scopeKey, PresenceFresh, session)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Presence{}
	for rows.Next() {
		var p Presence
		if err := rows.Scan(&p.Machine, &p.Session, &p.ParentSession, &p.Resource, &p.Intent, &p.RepoID, &p.SyncMode, &p.Since, &p.UpdatedAt, &p.Status); err != nil {
			return nil, err
		}
		p.Resource = NormalizeResourceForRepo(p.Resource, p.RepoID, repoName)
		if ResourcesOverlap(resource, p.Resource) {
			out = append(out, p)
			if len(out) == 5 {
				break
			}
		}
	}
	return out, rows.Err()
}

// IntentsOverlapping lists other sessions' live intents on resource (or a
// folder holding it, or a file inside it), as presence: how an agent editing
// a held file in another checkout tells the holder it is there too.
func (s *Store) IntentsOverlapping(ctx context.Context, scopeKey, resource, session string) ([]Presence, error) {
	resource = NormalizeResourceForRepo(resource, "")
	rows, err := s.Pool.Query(ctx, `SELECT session, resource, intent, created_at
		FROM coordination_intents
		WHERE scope_key = $1 AND expires_at > NOW() AND session <> $2 AND resource NOT LIKE 'inbox/%'
		ORDER BY created_at DESC LIMIT 5000`, scopeKey, session)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Presence{}
	for rows.Next() {
		var p Presence
		if err := rows.Scan(&p.Session, &p.Resource, &p.Intent, &p.Since); err != nil {
			return nil, err
		}
		p.Resource = NormalizeResourceForRepo(p.Resource, "")
		if !ResourcesOverlap(resource, p.Resource) {
			continue
		}
		p.UpdatedAt = p.Since
		out = append(out, p)
		if len(out) == 5 {
			break
		}
	}
	return out, rows.Err()
}
