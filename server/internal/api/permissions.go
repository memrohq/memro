// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/domain"
)

// Team permissions (ADR 0045 §8). Handlers ask for a permission, never a role,
// and this table is the only place a role turns into what it may do.
const (
	permMemoryRead             = "memory.read"
	permMemoryWrite            = "memory.write"
	permMemoryEditOwn          = "memory.edit_own"
	permMemoryEditAny          = "memory.edit_any"
	permCoordClaim             = "coord.claim"
	permCoordView              = "coord.view"
	permCoordTask              = "coord.task"
	permCoordPromptOwn         = "coord.prompt.own"
	permCoordPromptManaged     = "coord.prompt.managed"
	permCoordDecisionOwn       = "coord.decision.own"
	permCoordDecisionDelegated = "coord.decision.delegated"
	permCoordStopOwn           = "coord.stop.own"
	permCoordStopManaged       = "coord.stop.managed"
	permPolicyManage           = "policy.manage"
	permMembersManage          = "members.manage"
	permBillingView            = "billing.view"
)

var rolePermissions = map[string][]string{
	"owner":   {permMemoryRead, permMemoryWrite, permMemoryEditOwn, permMemoryEditAny, permCoordClaim, permCoordView, permCoordTask, permCoordPromptOwn, permCoordPromptManaged, permCoordDecisionOwn, permCoordDecisionDelegated, permCoordStopOwn, permCoordStopManaged, permPolicyManage, permMembersManage, permBillingView},
	"admin":   {permMemoryRead, permMemoryWrite, permMemoryEditOwn, permMemoryEditAny, permCoordClaim, permCoordView, permCoordTask, permCoordPromptOwn, permCoordPromptManaged, permCoordDecisionOwn, permCoordDecisionDelegated, permCoordStopOwn, permCoordStopManaged, permPolicyManage, permMembersManage, permBillingView},
	"member":  {permMemoryRead, permMemoryWrite, permMemoryEditOwn, permCoordClaim, permCoordView, permCoordTask, permCoordPromptOwn, permCoordDecisionOwn, permCoordStopOwn},
	"viewer":  {permMemoryRead, permCoordView},
	"billing": {permBillingView},
}

// teamCan reports whether the agent's person may do perm in their team. An
// agent outside a team has no team permissions; its own memory is its own.
func (a Agent) teamCan(perm string) bool {
	if a.Team == nil {
		return false
	}
	for _, p := range rolePermissions[a.TeamRole] {
		if p == perm {
			return true
		}
	}
	return false
}

// teamFor is the team a new memory belongs to: the agent's team when its
// person may write there, except profile memories, which stay personal. The
// team's policy then decides at read time who sees it (ADR 0045 §3).
func (a Agent) teamFor(m *domain.Memory) *uuid.UUID {
	if !a.teamCan(permMemoryWrite) || m.MemoryType == domain.Profile || m.IsSkill() {
		return nil
	}
	id := a.Team.ID
	return &id
}

// readTeam is the team scope a search or list adds to the agent's own
// memories, when its person may read the team's memory.
func (a Agent) readTeam() *domain.TeamScope {
	if !a.teamCan(permMemoryRead) {
		return nil
	}
	return a.Team
}
