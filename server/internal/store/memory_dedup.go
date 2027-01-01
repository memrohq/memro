// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/memrohq/memro/server/internal/domain"
)

// FindDuplicateMemory returns an existing active memory in the same agent,
// tenant, project, type and visibility scope when normalized text, event time,
// status and validity match. The SQL predicate and LIMIT keep duplicate checks bounded.
func (s *Store) FindDuplicateMemory(ctx context.Context, candidate *domain.Memory) (*domain.Memory, error) {
	if candidate.FileID != nil || candidate.AssetURL != nil {
		return nil, nil
	}
	if strings.TrimSpace(candidate.Content) == "" {
		return nil, nil
	}
	topics := candidate.Topics
	if topics == nil {
		topics = []string{}
	}
	ctx = memoryScope(ctx, candidate.TenantID, candidate.AgentID)
	var duplicateID uuid.UUID
	err := s.RLS.QueryRow(ctx, `SELECT id FROM memories
		WHERE agent_id=$1 AND tenant_id=$2 AND memory_type=$3 AND visibility=$4
		  AND project_id IS NOT DISTINCT FROM $5 AND team_id IS NOT DISTINCT FROM $6
		  AND COALESCE(topics, '{}')=$7::text[] AND COALESCE(is_atomic, false)=$8
		  AND file_id IS NULL AND asset_url IS NULL
		  AND COALESCE(fact_status,'confirmed')=COALESCE($10::text,'confirmed')
		  AND (fact_status IS NULL OR fact_status <> 'superseded')
		  AND valid_from IS NOT DISTINCT FROM $11 AND valid_until IS NOT DISTINCT FROM $12
		  AND event_date IS NOT DISTINCT FROM $13
		  AND (valid_until IS NULL OR valid_until > NOW())
		  AND btrim(regexp_replace(lower(content), '[^[:alnum:]]+', ' ', 'g')) =
		      btrim(regexp_replace(lower($9), '[^[:alnum:]]+', ' ', 'g'))
		ORDER BY created_at DESC LIMIT 1`, candidate.AgentID, candidate.TenantID, candidate.MemoryType,
		candidate.Visibility, candidate.ProjectID, candidate.TeamID, topics, candidate.IsAtomic, candidate.Content,
		nullable(candidate.FactStatus), candidate.ValidFrom, candidate.ValidUntil, candidate.EventDate).Scan(&duplicateID)
	if err == pgx.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return s.GetMemory(ctx, duplicateID, candidate.AgentID, candidate.TenantID)
}
