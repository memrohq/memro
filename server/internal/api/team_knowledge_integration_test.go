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

func TestBulkSharingPreviewConsentAuditAndUndo(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "projects", "projects": []string{shop}}, 200)
	author, peer := e.person("member", team), e.person("member", team)
	key := e.personalKey(author)
	path := "/teams/" + team.String() + "/memories/share"
	call := func(token string, req map[string]any, want int) map[string]any {
		t.Helper()
		code, b := e.do(nil, "", "POST", path, j(req), map[string]string{"Authorization": "Bearer " + token})
		e.must(want, code, b, "bulk share")
		var out map[string]any
		if want == 200 {
			if err := json.Unmarshal(b, &out); err != nil {
				t.Fatal(err)
			}
		}
		return out
	}
	save := func(content, project, kind string) string {
		id, _ := e.keySaveWith(key, map[string]any{"content": content, "project_id": project, "memory_type": kind, "topics": []string{"checkout"}})
		return id
	}
	id := save("Bulk refund policy", shop, "semantic")
	save("Private refund preference", shop, "profile")
	save("Excluded refund policy", "other", "semantic")
	req := map[string]any{"project_id": shop}
	call(key, req, 403)
	preview := call(author.session, req, 200)
	if preview["count"] != float64(1) || preview["token"] == nil || len(preview["sample"].([]any)) != 1 {
		t.Fatalf("preview: %+v", preview)
	}
	if slices.Contains(contents(e.keySearch(peer.key, "refund", shop)), "Bulk refund policy") {
		t.Fatal("preview disclosed a memory")
	}
	call(e.person("viewer", team).session, req, 403)
	call(author.session, map[string]any{}, 400)
	req["confirm"] = preview["token"]
	secondID := save("Bulk refund exception", shop, "semantic")
	call(author.session, req, 409)
	for _, selector := range []map[string]any{{"topic": "checkout"}, {"all": true}, {"project_id": shop}} {
		preview = call(author.session, selector, 200)
		if preview["count"] != float64(2) {
			t.Fatalf("policy mismatch: %+v", preview)
		}
	}
	req["confirm"] = preview["token"]
	done := call(author.session, req, 200)
	if done["count"] != float64(2) || done["batch_id"] == nil {
		t.Fatal(done)
	}
	seen := false
	for _, r := range e.keySearch(peer.key, "refund", shop) {
		if r.Content == "Bulk refund policy" && r.Author == author.email {
			seen = true
		}
	}
	if !seen {
		t.Fatal("missing author or shared result")
	}
	// Connector sync may replace metadata. A later type change must not prevent undo either.
	if _, err := e.st.Pool.Exec(context.Background(), `UPDATE memories SET metadata='{}', memory_type='profile' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	var agent string
	var tenant uuid.UUID
	if err := e.st.Pool.QueryRow(ctx, "SELECT agent_id, tenant_id FROM memories WHERE id=$1", secondID).Scan(&agent, &tenant); err != nil {
		t.Fatal(err)
	}
	old, err := e.st.GetMemory(ctx, uuid.MustParse(secondID), agent, tenant)
	if err != nil || old == nil {
		t.Fatal(err)
	}
	replacement := *old
	replacement.ID = uuid.New()
	replacement.Content = "Updated refund exception"
	if ok, err := e.st.ReplaceMemory(ctx, old.ID, &replacement, "correction"); err != nil || !ok {
		t.Fatalf("correct: %v", err)
	}
	undo := map[string]any{"undo": done["batch_id"]}
	if call(peer.session, undo, 200)["count"] != float64(0) {
		t.Fatal("a peer undid another member's share")
	}
	if call(author.session, undo, 200)["count"] != float64(2) {
		t.Error("undo failed")
	}
	if slices.Contains(contents(e.keySearch(peer.key, "refund", shop)), "Bulk refund policy") {
		t.Fatal("still shared after undo")
	}
	var count int
	if err := e.st.Pool.QueryRow(ctx, "SELECT count(*) FROM memories WHERE id IN ($1,$2) AND team_id IS NULL", id, replacement.ID).Scan(&count); err != nil || count != 2 {
		t.Fatalf("undo left a profile or correction shared: %d %v", count, err)
	}
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT count(*) FROM audit_log WHERE tenant_id=$1 AND resource_id=$2 AND action IN ('team_memory.promote','team_memory.unshare')`, team, id).Scan(&count); err != nil || count != 2 {
		t.Fatalf("audit %d %v", count, err)
	}
	if err := e.st.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_log WHERE tenant_id=$1 AND resource_id=$2 AND action='team_memory.unshare'`, team, secondID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("archived unshare audit: %d %v", count, err)
	}
	restored, err := e.st.RestoreMemory(ctx, old.ID, agent, tenant)
	if err != nil || restored == nil || restored.TeamID != nil {
		t.Fatalf("restoring a corrected version after undo must keep it personal: %v, %v", restored, err)
	}

}
