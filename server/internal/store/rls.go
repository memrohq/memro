// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/db"
)

func memoryScope(ctx context.Context, tenantID uuid.UUID, agentID string) context.Context {
	return db.WithRLSScope(ctx, tenantID, agentID, nil)
}

func memoryTeamScope(ctx context.Context, tenantID uuid.UUID, agentID string, teamID *uuid.UUID) context.Context {
	return db.WithRLSScope(ctx, tenantID, agentID, teamID)
}

func systemMemoryScope(ctx context.Context, reason string) context.Context {
	return db.WithRLSBypass(ctx, "system:memro", reason)
}
