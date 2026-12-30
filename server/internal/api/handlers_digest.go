// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http"
	"strconv"
	"time"
)

// GET /me/digest?days=7. A signed-in person can see only their own account's
// memories, coordination scope, and recall counts.
func (s *Server) meDigest(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if a.UserID == nil || a.EndUser != "" {
		httpError(w, http.StatusForbidden, "A user-owned Memro identity is required")
		return
	}
	days := 7
	if v := r.URL.Query().Get("days"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 31 {
			httpError(w, http.StatusBadRequest, "days must be between 1 and 31")
			return
		}
		days = n
	}
	now := time.Now().UTC()
	since := now.AddDate(0, 0, -days)
	scope := coordinationScope(a)
	counts, err := s.store.CoordinationOutcomeCounts(r.Context(), scope, *a.UserID, a.TenantID, since)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read digest events")
		return
	}
	recalls, recallCount, err := s.store.TopMemoryRecalls(r.Context(), scope, *a.UserID, a.TenantID, since, 3)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read digest recalls")
		return
	}
	memories, memoryCount, err := s.store.UserDigestMemories(r.Context(), *a.UserID, a.TenantID, since, 3)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read new memories")
		return
	}
	rules, ruleCount, err := s.store.UserDigestRules(r.Context(), *a.UserID, a.TenantID, since, 3)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read new rules")
		return
	}
	sessions, tools, err := s.store.CoordinationSessionStats(r.Context(), scope, *a.UserID, a.TenantID, since)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read active sessions")
		return
	}
	active, pending, err := s.store.UserActiveAgentCounts(r.Context(), scope, *a.UserID, a.TenantID)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read active agents")
		return
	}
	activity := counts["deny"] + counts["waited"] + counts["warn"] + counts["git-deny"] + counts["commit-deny"] + counts["busy"] + counts["shared-edit"] + counts["rule-warn"] + counts["rule-shown"] + int(recallCount) + memoryCount + ruleCount + active + pending
	writeJSON(w, http.StatusOK, map[string]any{
		"days": days, "from": since, "to": now,
		"has_activity":            activity > 0,
		"overwrites_prevented":    counts["deny"] + counts["waited"],
		"merge_conflict_warnings": counts["warn"],
		"blocked_git_wipes":       counts["git-deny"], "blocked_commits": counts["commit-deny"],
		"rule_warnings": counts["rule-warn"], "rules_shown": counts["rule-shown"], "memories_recalled": recallCount, "top_memories": recalls,
		"new_memories_count": memoryCount, "new_memories": memories,
		"new_rules_count": ruleCount, "new_rules": rules,
		"agents_active": active, "sessions": sessions, "tools": tools, "pending_approvals": pending,
	})
}
