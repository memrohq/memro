// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"time"
)

// OrphanedTask is an open task whose assigned agent has gone away (#515).
type OrphanedTask struct {
	ID, ScopeKey, Title, Assignee, Creator string
}

// ClaimOrphanedTasks finds open tasks named to an agent session that has had
// no live status for grace (its window closed, crashed or went quiet), records
// an assignee_gone event on each so it is reported once, and returns them.
// Only tasks an agent created are returned: that agent is the one to tell.
func (s *Store) ClaimOrphanedTasks(ctx context.Context, grace time.Duration, limit int) ([]OrphanedTask, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `SELECT t.id, t.scope_key, t.title, t.assignee, t.created_by->>'session'
		FROM coordination_tasks t
		WHERE t.state IN ('ready', 'queued', 'blocked') AND t.assignee LIKE '%:%' AND t.assignee NOT LIKE 'any:%'
		  AND t.created_by->>'kind' = 'agent' AND COALESCE(t.created_by->>'session', '') LIKE '%:%'
		  AND t.updated_at < NOW() - make_interval(secs => $1)
		  AND NOT EXISTS (SELECT 1 FROM coordination_leases l WHERE l.resource = 'agents/' || t.assignee
		      AND l.released_at IS NULL AND l.expires_at > NOW() - make_interval(secs => $1))
		  AND NOT EXISTS (SELECT 1 FROM coordination_task_events e WHERE e.task_id = t.id AND e.event_type = 'assignee_gone'
		      AND e.occurred_at > t.updated_at)
		ORDER BY t.updated_at LIMIT $2 FOR UPDATE OF t SKIP LOCKED`, grace.Seconds(), limit)
	if err != nil {
		return nil, err
	}
	var out []OrphanedTask
	for rows.Next() {
		var o OrphanedTask
		if err := rows.Scan(&o.ID, &o.ScopeKey, &o.Title, &o.Assignee, &o.Creator); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, o)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, o := range out {
		if err := s.appendTaskEvent(ctx, tx, o.ID, o.ScopeKey, "assignee_gone", nil, TaskActor{Kind: "system"}, nil, nil,
			o.Assignee+" has had no live status for "+grace.String()); err != nil {
			return nil, err
		}
	}
	return out, tx.Commit(ctx)
}
