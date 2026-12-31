// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import "context"

// PendingReview is a reminder, never permission to approve an attempt.
// Keep briefs, diffs and verification logs out of context recovery.
type PendingReview struct {
	ID     string `json:"id"`
	Repo   string `json:"repo"`
	Title  string `json:"title"`
	Worker string `json:"worker"`
	Commit string `json:"commit"`
}

// PendingReviews recovers the agent creator's current review queue even
// after the original inbox notice was read. A new attempt replaces the old one.
func (s *Store) PendingReviews(ctx context.Context, scope, user, session string) ([]PendingReview, error) {
	rows, err := s.Pool.Query(ctx, `SELECT t.id, t.repo, left(t.title, 100), a.session, left(COALESCE(t.result->>'commit',''), 12)
		FROM coordination_tasks t
		JOIN coordination_task_attempts a ON a.id=t.current_attempt_id AND a.task_id=t.id
		WHERE t.scope_key=$1 AND t.state='review_required' AND t.review='agent'
		  AND t.created_by->>'kind'='agent' AND t.created_by->>'user_id'=$2
		  AND t.created_by->>'session'=$3 AND a.session<>$3
		ORDER BY t.updated_at DESC, t.id LIMIT 3`, scope, user, session)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []PendingReview{}
	for rows.Next() {
		var p PendingReview
		if err := rows.Scan(&p.ID, &p.Repo, &p.Title, &p.Worker, &p.Commit); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}
