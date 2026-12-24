// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"slices"
	"testing"

	"github.com/google/uuid"
)

func TestPersonalMemoryStaysPrivateUntilExplicitlyPromotedToTeam(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "projects", "projects": []string{shop}}, 200)
	asha := e.person("member", team)
	ben := e.person("member", team)
	personalKey := e.personalKey(asha)
	decision := "Shop refunds require a second approval."
	private := "Asha private note about refund experiments."
	decisionID, _ := e.keySaveWith(personalKey, map[string]any{"content": decision, "memory_type": "semantic", "project_id": shop})
	_, _ = e.keySaveWith(personalKey, map[string]any{"content": private, "memory_type": "semantic", "project_id": shop})
	if got := contents(e.keySearch(ben.key, "refund", shop)); slices.Contains(got, decision) || slices.Contains(got, private) {
		t.Fatalf("personal memories were visible before explicit promotion: %q", got)
	}

	status, body := e.do(nil, "", "POST", "/teams/"+team.String()+"/memories/"+decisionID+"/promote", j(map[string]any{
		"project_id": shop, "reason": "This is the team's approved refund rule.",
	}), map[string]string{"Authorization": "Bearer " + personalKey})
	e.must(200, status, body, "explicitly promote a personal memory")
	var promoted struct {
		Shared bool `json:"shared"`
		Memory struct {
			ID       uuid.UUID      `json:"id"`
			TeamID   *uuid.UUID     `json:"team_id"`
			Project  *string        `json:"project_id"`
			Metadata map[string]any `json:"metadata"`
		} `json:"memory"`
	}
	if err := json.Unmarshal(body, &promoted); err != nil {
		t.Fatal(err)
	}
	if !promoted.Shared || promoted.Memory.ID.String() != decisionID || promoted.Memory.TeamID == nil || *promoted.Memory.TeamID != team ||
		promoted.Memory.Project == nil || *promoted.Memory.Project != shop || promoted.Memory.Metadata["team_share_reason"] != "This is the team's approved refund rule." {
		t.Fatalf("promotion result = %+v", promoted)
	}
	results := e.keySearch(ben.key, "refund", shop)
	got := contents(results)
	if !slices.Contains(got, decision) || slices.Contains(got, private) {
		t.Fatalf("team search after explicit promotion = %q", got)
	}
	for _, result := range results {
		if result.Content == decision && result.Author != asha.email {
			t.Fatalf("promoted memory author = %q, want %q", result.Author, asha.email)
		}
	}
	var action, auditReason string
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT action,reason FROM audit_log WHERE tenant_id=$1 AND resource_id=$2 ORDER BY created_at DESC LIMIT 1`, team, decisionID).Scan(&action, &auditReason); err != nil {
		t.Fatal(err)
	}
	if action != "team_memory.promote" || auditReason != "This is the team's approved refund rule." {
		t.Fatalf("promotion audit action=%q reason=%q", action, auditReason)
	}
}

func TestTeamPromotionRequiresWritePermissionAndApprovedScope(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "projects", "projects": []string{shop}}, 200)
	member := e.person("member", team)
	viewer := e.person("viewer", team)
	outsider := e.person("")
	key := e.personalKey(member)
	share := func(id, actorKey, project string, want int) {
		t.Helper()
		status, body := e.do(nil, "", "POST", "/teams/"+team.String()+"/memories/"+id+"/promote", j(map[string]any{
			"project_id": project, "reason": "Explicitly approved for team knowledge.",
		}), map[string]string{"Authorization": "Bearer " + actorKey})
		e.must(want, status, body, "share personal memory")
	}
	decisionID, _ := e.keySaveWith(key, map[string]any{"content": "Shop retry rule for billing jobs.", "memory_type": "semantic", "project_id": shop})
	share(decisionID, key, blog, 403)
	viewerKey := e.personalKey(viewer)
	viewerMemoryID, _ := e.keySaveWith(viewerKey, map[string]any{"content": "Viewer note about billing jobs.", "memory_type": "semantic", "project_id": shop})
	share(viewerMemoryID, viewerKey, shop, 403)
	outsiderKey := e.personalKey(outsider)
	outsiderMemoryID, _ := e.keySaveWith(outsiderKey, map[string]any{"content": "Outsider billing note.", "memory_type": "semantic", "project_id": shop})
	share(outsiderMemoryID, outsiderKey, shop, 403)
	share(decisionID, outsiderKey, shop, 404)

	profileID, _ := e.keySaveWith(key, map[string]any{"content": "I prefer quiet workspaces.", "memory_type": "profile"})
	share(profileID, key, shop, 403)
	if got := contents(e.keySearch(owner.key, "billing jobs", shop)); slices.Contains(got, "Shop retry rule for billing jobs.") {
		t.Fatalf("rejected promotion became visible: %q", got)
	}
}
