// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"fmt"
	"time"
)

// OrphanedTask is an open task whose assigned agent has gone away (#515).
type OrphanedTask struct {
	ID, ScopeKey, Title, Assignee, Creator string
}

// liveIn matches a coordination row in the task's scope, or in one of its
// team's project scopes ("project:<team>:<repo>" for a "team:<team>" task).
const liveIn = `(%[1]s.scope_key = t.scope_key OR (t.scope_key LIKE 'team:%%' AND %[1]s.scope_key LIKE 'project:' || substr(t.scope_key, 6) || ':%%'))`

// OrphanedTasks lists open tasks named to an agent session (not a person or
// any:<tool>) that an agent created, unchanged for grace, whose assignee has
// no live claim, recent hook activity, synced presence or task work in scope,
// including results from a session whose status lease has already ended,
// and that were not reported since they last changed.
func (s *Store) OrphanedTasks(ctx context.Context, grace time.Duration, limit int) ([]OrphanedTask, error) {
	rows, err := s.Pool.Query(ctx, `SELECT t.id, t.scope_key, t.title, t.assignee, t.created_by->>'session'
		FROM coordination_tasks t
		WHERE t.state IN ('ready', 'queued', 'blocked') AND t.assignee ~ '^[a-z][a-z0-9_-]*:[^:]'
		  AND t.assignee NOT LIKE 'any:%' AND t.assignee NOT LIKE 'person:%' AND t.assignee NOT LIKE 'key:%'
		  AND t.created_by->>'kind' = 'agent' AND COALESCE(t.created_by->>'session', '') LIKE '%:%'
		  AND t.updated_at < NOW() - make_interval(secs => $1)
		  AND NOT EXISTS (SELECT 1 FROM coordination_leases l WHERE `+sprintfLive("l")+`
		      AND ((l.resource = 'agents/' || t.assignee AND l.released_at IS NULL
		            AND l.expires_at > NOW() - make_interval(secs => $1))
		        OR (l.holder_session = t.assignee AND
		           ((l.released_at IS NULL AND l.expires_at > NOW())
		             OR l.heartbeat_at > NOW() - make_interval(secs => $1)))))
		  AND NOT EXISTS (SELECT 1 FROM coordination_activity a WHERE a.session = t.assignee
		      AND a.created_at > NOW() - make_interval(secs => $1) AND `+sprintfLive("a")+`)
		  AND NOT EXISTS (SELECT 1 FROM coordination_events h WHERE h.session = t.assignee
		      AND h.tool <> '' AND h.tool <> 'server' AND h.outcome NOT IN ('conflict-pair-notified','symbol-conflict-notified','person-conflict-notified')
		      AND h.created_at > NOW() - make_interval(secs => $1) AND `+sprintfLive("h")+`)
		  AND NOT EXISTS (SELECT 1 FROM coordination_task_events w WHERE w.actor->>'session' = t.assignee
		      AND w.actor->>'kind' = 'agent' AND w.occurred_at > NOW() - make_interval(secs => $1)
		      AND `+sprintfLive("w")+`)
		  AND NOT EXISTS (SELECT 1 FROM coordination_presence p WHERE p.session = t.assignee
		      AND p.updated_at > NOW() - make_interval(secs => $1) AND `+sprintfLive("p")+`)
		  AND NOT EXISTS (SELECT 1 FROM coordination_task_events e WHERE e.task_id = t.id AND e.event_type = 'assignee_gone'
		      AND e.occurred_at > t.updated_at)
		ORDER BY t.updated_at LIMIT $2`, grace.Seconds(), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []OrphanedTask
	for rows.Next() {
		var o OrphanedTask
		if err := rows.Scan(&o.ID, &o.ScopeKey, &o.Title, &o.Assignee, &o.Creator); err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

// MarkOrphanReported records that the creator was told, after delivery, so a
// failed delivery is retried on the next pass.
func (s *Store) MarkOrphanReported(ctx context.Context, o OrphanedTask, note string) error {
	return s.appendTaskEvent(ctx, s.Pool, o.ID, o.ScopeKey, "assignee_gone", nil, TaskActor{Kind: "system"}, nil, nil, note)
}

// WithJobLock runs fn only if no other server instance holds the named job
// lock; ran is false when another instance is running it.
func (s *Store) WithJobLock(ctx context.Context, name string, fn func() error) (ran bool, err error) {
	conn, err := s.Pool.Acquire(ctx)
	if err != nil {
		return false, err
	}
	defer conn.Release()
	if err = conn.QueryRow(ctx, `SELECT pg_try_advisory_lock(hashtextextended('memro-job:' || $1, 0))`, name).Scan(&ran); err != nil || !ran {
		return false, err
	}
	defer conn.Exec(context.WithoutCancel(ctx), `SELECT pg_advisory_unlock(hashtextextended('memro-job:' || $1, 0))`, name)
	return true, fn()
}

func sprintfLive(alias string) string { return fmt.Sprintf(liveIn, alias) }
