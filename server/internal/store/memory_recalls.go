// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"time"

	"github.com/google/uuid"
)

// MemoryRecall is a memory returned to an agent by search, with its count in
// the requested period. No search query or prompt is retained.
type MemoryRecall struct {
	MemoryID uuid.UUID `json:"memory_id"`
	Content  string    `json:"content"`
	Count    int64     `json:"count"`
}

// AddMemoryRecalls records only the IDs of memories returned by a successful
// search. The coordination scope and user/tenant filters keep digests isolated.
func (s *Store) AddMemoryRecalls(ctx context.Context, scopeKey, agentID string, ids []uuid.UUID, at time.Time) error {
	if len(ids) == 0 {
		return nil
	}
	day := at.UTC().Truncate(24 * time.Hour)
	for _, id := range ids {
		if _, err := s.Pool.Exec(ctx, `INSERT INTO memory_recall_counts
			(scope_key, day, agent_id, memory_id, count) VALUES ($1, $2::date, $3, $4, 1)
			ON CONFLICT (scope_key, day, agent_id, memory_id)
			DO UPDATE SET count = memory_recall_counts.count + 1`, scopeKey, day, agentID, id); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) PruneMemoryRecallCounts(ctx context.Context, before time.Time) error {
	_, err := s.Pool.Exec(ctx, `DELETE FROM memory_recall_counts WHERE day < $1::date`, before)
	return err
}

// TopMemoryRecalls returns the most frequently returned memories in a scope
// since since. Deleted memories are omitted by the join.
func (s *Store) TopMemoryRecalls(ctx context.Context, scopeKey string, userID, tenantID uuid.UUID, since time.Time, limit int) ([]MemoryRecall, int64, error) {
	ctx = systemMemoryScope(ctx, "user digest across owned agents")
	var total int64
	if err := s.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(r.count), 0) FROM memory_recall_counts r
		JOIN agent_identities a ON a.id = r.agent_id
		WHERE r.scope_key = $1 AND a.user_id = $2 AND a.tenant_id = $3 AND r.day >= $4::date`, scopeKey, userID, tenantID, since).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.RLS.Query(ctx, `SELECT r.memory_id, m.content, SUM(r.count) AS n
		FROM memory_recall_counts r JOIN memories m ON m.id = r.memory_id AND m.agent_id = r.agent_id
		JOIN agent_identities a ON a.id = r.agent_id
		WHERE r.scope_key = $1 AND a.user_id = $2 AND a.tenant_id = $3 AND m.tenant_id = $3 AND r.day >= $4::date
		GROUP BY r.memory_id, m.content ORDER BY n DESC, r.memory_id LIMIT $5`, scopeKey, userID, tenantID, since, limit)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := make([]MemoryRecall, 0, limit)
	for rows.Next() {
		var r MemoryRecall
		if err := rows.Scan(&r.MemoryID, &r.Content, &r.Count); err != nil {
			return nil, 0, err
		}
		out = append(out, r)
	}
	return out, total, rows.Err()
}
