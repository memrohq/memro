// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"sort"
	"time"

	"github.com/google/uuid"
)

type DigestMemory struct {
	Content string    `json:"content"`
	Created time.Time `json:"created_at"`
}

// UserDigestMemories returns recent memories written by identities owned by
// this user in this tenant. It never widens to other members of the tenant.
// Connector imports (a GitHub PR, a Slack thread) are left out: they are copies
// of documents, not something an agent learned this week.
func (s *Store) UserDigestMemories(ctx context.Context, userID, tenantID uuid.UUID, since time.Time, limit int) ([]DigestMemory, int, error) {
	ctx = systemMemoryScope(ctx, "user digest across owned agents")
	var count int
	err := s.RLS.QueryRow(ctx, `SELECT COUNT(*) FROM memories m JOIN agent_identities a ON a.id = m.agent_id
		WHERE a.user_id = $1 AND m.tenant_id = $2 AND m.created_at >= $3 AND COALESCE(m.metadata->>'source', '') <> 'memro-hook' AND m.connection_id IS NULL`, userID, tenantID, since).Scan(&count)
	if err != nil {
		return nil, 0, err
	}
	rows, err := s.RLS.Query(ctx, `SELECT m.content, m.created_at FROM memories m JOIN agent_identities a ON a.id = m.agent_id
		WHERE a.user_id = $1 AND m.tenant_id = $2 AND m.created_at >= $3 AND COALESCE(m.metadata->>'source', '') <> 'memro-hook' AND m.connection_id IS NULL
		ORDER BY m.created_at DESC LIMIT $4`, userID, tenantID, since, limit)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := make([]DigestMemory, 0, limit)
	for rows.Next() {
		var m DigestMemory
		if err := rows.Scan(&m.Content, &m.Created); err != nil {
			return nil, 0, err
		}
		out = append(out, m)
	}
	return out, count, rows.Err()
}

func (s *Store) CoordinationOutcomeCounts(ctx context.Context, scopeKey string, userID, tenantID uuid.UUID, since time.Time) (map[string]int, error) {
	rows, err := s.Pool.Query(ctx, `SELECT e.outcome, COUNT(*) FROM coordination_events e
		JOIN agent_identities a ON a.id = e.agent_id
		WHERE e.scope_key = $1 AND a.user_id = $2 AND a.tenant_id = $3 AND e.created_at >= $4 GROUP BY e.outcome`, scopeKey, userID, tenantID, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]int{}
	for rows.Next() {
		var outcome string
		var n int
		if err := rows.Scan(&outcome, &n); err != nil {
			return nil, err
		}
		out[outcome] = n
	}
	return out, rows.Err()
}

func (s *Store) CoordinationSessionStats(ctx context.Context, scopeKey string, userID, tenantID uuid.UUID, since time.Time) (int, []string, error) {
	rows, err := s.Pool.Query(ctx, `SELECT DISTINCT e.tool, e.session FROM coordination_events e
		JOIN agent_identities a ON a.id = e.agent_id
		WHERE e.scope_key = $1 AND a.user_id = $2 AND a.tenant_id = $3 AND e.created_at >= $4`, scopeKey, userID, tenantID, since)
	if err != nil {
		return 0, nil, err
	}
	defer rows.Close()
	sessions := map[string]bool{}
	tools := map[string]bool{}
	for rows.Next() {
		var tool, session string
		if err := rows.Scan(&tool, &session); err != nil {
			return 0, nil, err
		}
		if session != "" {
			sessions[session] = true
		}
		if tool != "" {
			tools[tool] = true
		}
	}
	if err := rows.Err(); err != nil {
		return 0, nil, err
	}
	toolList := make([]string, 0, len(tools))
	for tool := range tools {
		toolList = append(toolList, tool)
	}
	sort.Strings(toolList)
	return len(sessions), toolList, nil
}

func (s *Store) UserActiveAgentCounts(ctx context.Context, scopeKey string, userID, tenantID uuid.UUID) (active, waiting int, err error) {
	err = s.Pool.QueryRow(ctx, `SELECT COUNT(*) FILTER (WHERE l.resource LIKE 'agents/%'),
		COUNT(*) FILTER (WHERE l.resource LIKE 'agents/%' AND l.intent LIKE 'waiting for you%')
		FROM coordination_leases l JOIN agent_identities a ON a.id = l.holder_agent_id
		WHERE l.scope_key = $1 AND a.user_id = $2 AND a.tenant_id = $3
		AND l.released_at IS NULL AND l.expires_at > NOW()`, scopeKey, userID, tenantID).Scan(&active, &waiting)
	return
}

func (s *Store) UserDigestRules(ctx context.Context, userID, tenantID uuid.UUID, since time.Time, limit int) ([]DigestMemory, int, error) {
	ctx = systemMemoryScope(ctx, "user digest rules across owned agents")
	var count int
	err := s.RLS.QueryRow(ctx, `SELECT COUNT(*) FROM memories m JOIN agent_identities a ON a.id = m.agent_id
		WHERE a.user_id = $1 AND m.tenant_id = $2 AND m.created_at >= $3 AND m.metadata->>'source' = 'memro-hook'`, userID, tenantID, since).Scan(&count)
	if err != nil {
		return nil, 0, err
	}
	rows, err := s.RLS.Query(ctx, `SELECT m.content, m.created_at FROM memories m JOIN agent_identities a ON a.id = m.agent_id
		WHERE a.user_id = $1 AND m.tenant_id = $2 AND m.created_at >= $3 AND m.metadata->>'source' = 'memro-hook'
		ORDER BY m.created_at DESC LIMIT $4`, userID, tenantID, since, limit)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := make([]DigestMemory, 0, limit)
	for rows.Next() {
		var m DigestMemory
		if err := rows.Scan(&m.Content, &m.Created); err != nil {
			return nil, 0, err
		}
		out = append(out, m)
	}
	return out, count, rows.Err()
}
