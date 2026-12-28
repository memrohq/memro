// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
)

// PromotePersonalMemoryToTeam explicitly moves one of the caller's personal
// memories into a team and project scope. The guarded update makes concurrent
// promotions fail instead of changing a memory twice.
func (s *Store) PromotePersonalMemoryToTeam(ctx context.Context, id uuid.UUID, agentID string, tenantID, teamID uuid.UUID, projectID, reason string) (*domain.Memory, error) {
	ctx = memoryTeamScope(ctx, tenantID, agentID, &teamID)
	tag, err := s.RLS.Exec(ctx, `UPDATE memories
		SET team_id=$4, project_id=$5,
			metadata=(CASE WHEN jsonb_typeof(metadata)='object' THEN metadata ELSE '{}'::jsonb END) || jsonb_build_object('team_share_reason',$6::text)
		WHERE id=$1 AND agent_id=$2 AND tenant_id=$3 AND team_id IS NULL AND memory_type <> 'profile'`,
		id, agentID, tenantID, teamID, projectID, reason)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, nil
	}
	return s.GetMemory(ctx, id, agentID, tenantID)
}
