// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import "context"

type RunningTaskTitle struct {
	Session string `json:"session"`
	Repo    string `json:"repo"`
	Title   string `json:"title"`
}

// RunningTaskTitles projects only live attempts. A pool's assignee is not
// the worker, and a ready task is not evidence that someone started it.
func (s *Store) RunningTaskTitles(ctx context.Context, scope string) ([]RunningTaskTitle, error) {
	rows, err := s.Pool.Query(ctx, `SELECT a.session, t.repo, left(t.title, 120)
		FROM coordination_tasks t JOIN coordination_task_attempts a
		ON a.task_id=t.id AND a.id=t.current_attempt_id
		WHERE t.scope_key=$1 AND t.state IN ('running','waiting_for_input')
		AND a.status='current' AND a.lease_expires_at>now() AND a.session<>''
		ORDER BY t.updated_at DESC, t.id LIMIT 200`, scope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []RunningTaskTitle{}
	for rows.Next() {
		var row RunningTaskTitle
		if err := rows.Scan(&row.Session, &row.Repo, &row.Title); err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	return out, rows.Err()
}
