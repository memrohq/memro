// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"
)

type CoordinationPersonHandoff struct {
	ID          uuid.UUID `json:"id"`
	RepoID      string    `json:"repo_id"`
	SenderID    uuid.UUID `json:"sender_user_id"`
	RecipientID uuid.UUID `json:"recipient_user_id"`
	Summary     string    `json:"summary"`
	TaskCount   int       `json:"task_count"`
	HoldCount   int       `json:"hold_count"`
	CreatedAt   time.Time `json:"created_at"`
}

// SuggestedCoordinationHandoffReceiver chooses the project path owner that
// owns the most source-person task/hold paths, ignoring revoked memberships.
func (s *Store) SuggestedCoordinationHandoffReceiver(ctx context.Context, project CoordinationProject, from uuid.UUID) (*uuid.UUID, error) {
	rows, err := s.CoordinationPathOwners(ctx, project.TenantID, project.RepoID)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	scope := CoordinationProjectScope(project.TenantID, project.RepoID)
	teamScope := "team:" + project.TenantID.String()
	paths := []string{}
	tasks, err := s.Pool.Query(ctx, `SELECT DISTINCT unnest(paths) FROM coordination_tasks
		WHERE (scope_key=$1 OR (scope_key=$2 AND (repo=$3 OR repo=$4))) AND state IN ('queued','ready')
		AND (assignee='person:'||$5 OR (created_by->>'user_id'=$5 AND COALESCE(created_by->>'session','')<>'' AND assignee=created_by->>'session'))`,
		scope, teamScope, project.CanonicalRepo, ProjectRepoName(project.CanonicalRepo), from.String())
	if err != nil {
		return nil, err
	}
	for tasks.Next() {
		var p string
		if err := tasks.Scan(&p); err != nil {
			tasks.Close()
			return nil, err
		}
		paths = append(paths, projectRelativePath(p, project))
	}
	if err := tasks.Err(); err != nil {
		tasks.Close()
		return nil, err
	}
	tasks.Close()
	holds, err := s.Pool.Query(ctx, `SELECT l.resource FROM coordination_leases l JOIN agent_identities a ON a.id=l.holder_agent_id
		WHERE l.scope_key=$1 AND l.released_at IS NULL AND l.expires_at>NOW() AND a.user_id=$2`, scope, from)
	if err != nil {
		return nil, err
	}
	for holds.Next() {
		var p string
		if err := holds.Scan(&p); err != nil {
			holds.Close()
			return nil, err
		}
		paths = append(paths, projectRelativePath(p, project))
	}
	if err := holds.Err(); err != nil {
		holds.Close()
		return nil, err
	}
	holds.Close()
	counts := map[uuid.UUID]int{}
	for _, p := range paths {
		var best *CoordinationPathOwner
		for i := range rows {
			prefix := rows[i].PathPrefix
			if (p == prefix || strings.HasPrefix(p, prefix+"/")) && (best == nil || len(prefix) > len(best.PathPrefix)) {
				best = &rows[i]
			}
		}
		if best != nil && best.OwnerUserID != from {
			counts[best.OwnerUserID]++
		}
	}
	candidates := make([]uuid.UUID, 0, len(counts))
	for id := range counts {
		candidates = append(candidates, id)
	}
	away, err := s.CoordinationAwayUsers(ctx, project.TenantID, candidates)
	if err != nil {
		return nil, err
	}
	var winner *uuid.UUID
	bestCount := 0
	for id, n := range counts {
		if away[id] {
			continue
		}
		if n > bestCount || (n == bestCount && winner != nil && id.String() < winner.String()) {
			x := id
			winner = &x
			bestCount = n
		}
	}
	return winner, nil
}

func projectRelativePath(raw string, project CoordinationProject) string {
	p := strings.Trim(raw, "/")
	name := ProjectRepoName(project.CanonicalRepo)
	if strings.HasPrefix(p, name+"/") {
		p = strings.TrimPrefix(p, name+"/")
	}
	return p
}

func (s *Store) HandoffCoordinationPerson(ctx context.Context, project CoordinationProject, from, to uuid.UUID, summary string, actor TaskActor) (CoordinationPersonHandoff, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return CoordinationPersonHandoff{}, err
	}
	defer tx.Rollback(ctx)
	scope := CoordinationProjectScope(project.TenantID, project.RepoID)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('person-handoff:'||$1||':'||$2,0))`, project.RepoID, from); err != nil {
		return CoordinationPersonHandoff{}, err
	}
	var nTasks int
	teamScope := "team:" + project.TenantID.String()
	rows, err := tx.Query(ctx, `SELECT id,assignee,scope_key FROM coordination_tasks WHERE (scope_key=$1 OR (scope_key=$2 AND (repo=$3 OR repo=$4)))
		AND (assignee='person:'||$5 OR (created_by->>'user_id'=$5 AND COALESCE(created_by->>'session','')<>'' AND assignee=created_by->>'session'))
		AND state IN ('queued','ready') ORDER BY id FOR UPDATE`,
		scope, teamScope, project.CanonicalRepo, ProjectRepoName(project.CanonicalRepo), from.String())
	if err != nil {
		return CoordinationPersonHandoff{}, err
	}
	type taskRow struct{ id, assignee, scope string }
	var selected []taskRow
	for rows.Next() {
		var t taskRow
		if err := rows.Scan(&t.id, &t.assignee, &t.scope); err != nil {
			rows.Close()
			return CoordinationPersonHandoff{}, err
		}
		selected = append(selected, t)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return CoordinationPersonHandoff{}, err
	}
	rows.Close()
	for _, t := range selected {
		next := "person:" + to.String()
		if _, err = tx.Exec(ctx, `UPDATE coordination_tasks SET assignee=$2,updated_at=NOW() WHERE id=$1`, t.id, next); err != nil {
			return CoordinationPersonHandoff{}, err
		}
		if err = s.appendTaskEvent(ctx, tx, t.id, t.scope, "person_handoff", nil, actor, nullable(t.assignee), &next, summary); err != nil {
			return CoordinationPersonHandoff{}, err
		}
		nTasks++
	}
	leases, err := tx.Exec(ctx, `UPDATE coordination_leases l SET released_at=NOW(),release_status='handoff',handoff_summary=$3,handoff_to=$4
		FROM agent_identities a WHERE l.holder_agent_id=a.id AND l.scope_key=$1 AND a.user_id=$2 AND l.released_at IS NULL AND l.expires_at>NOW()`, scope, from, summary, "person:"+to.String())
	if err != nil {
		return CoordinationPersonHandoff{}, err
	}
	nHolds := int(leases.RowsAffected())
	var notice CoordinationPersonHandoff
	err = tx.QueryRow(ctx, `INSERT INTO coordination_handoff_notifications(tenant_id,repo_id,recipient_user_id,sender_user_id,summary,task_count,hold_count)
		VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,repo_id,sender_user_id,recipient_user_id,summary,task_count,hold_count,created_at`, project.TenantID, project.RepoID, to, from, summary, nTasks, nHolds).
		Scan(&notice.ID, &notice.RepoID, &notice.SenderID, &notice.RecipientID, &notice.Summary, &notice.TaskCount, &notice.HoldCount, &notice.CreatedAt)
	if err != nil {
		return CoordinationPersonHandoff{}, err
	}
	if err = tx.Commit(ctx); err != nil {
		return CoordinationPersonHandoff{}, err
	}
	return notice, nil
}

func (s *Store) CoordinationPersonHandoffNotifications(ctx context.Context, project CoordinationProject, recipient uuid.UUID) ([]CoordinationPersonHandoff, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id,repo_id,sender_user_id,recipient_user_id,summary,task_count,hold_count,created_at
		FROM coordination_handoff_notifications WHERE tenant_id=$1 AND repo_id=$2 AND recipient_user_id=$3 ORDER BY created_at DESC LIMIT 100`, project.TenantID, project.RepoID, recipient)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []CoordinationPersonHandoff{}
	for rows.Next() {
		var n CoordinationPersonHandoff
		if err := rows.Scan(&n.ID, &n.RepoID, &n.SenderID, &n.RecipientID, &n.Summary, &n.TaskCount, &n.HoldCount, &n.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}
