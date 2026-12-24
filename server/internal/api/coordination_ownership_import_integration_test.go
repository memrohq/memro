// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/auth"
	"github.com/memrohq/memro/server/internal/store"
)

func addGitHubLogin(t *testing.T, e *env, tenantID uuid.UUID, person teammate, login string) {
	t.Helper()
	identity, _, _, _, err := e.st.AgentForAPIKey(context.Background(), auth.HashToken(person.key))
	if err != nil || identity == nil {
		t.Fatalf("resolve member API key identity: %v", err)
	}
	_, err = e.st.Pool.Exec(context.Background(), `INSERT INTO connector_connections(
		id,tenant_id,agent_id,provider,account_id,account_name,external_user_id,external_user_name,credentials,status)
		VALUES($1,$2,$3,'github',$4,'acme','gh-user-'||$5,$6,$7,'active')`,
		uuid.New(), tenantID, identity.ID, "installation-"+login, login, login, []byte("sealed-test-credentials"))
	if err != nil {
		t.Fatal(err)
	}
}

func TestProjectCodeownersImportPreviewsMapsAndAppliesOnlyProjectMembers(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	outsider := e.person("member", team)
	repoID := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repoID, member, true)
	addGitHubLogin(t, e, team, member, "alice")
	addGitHubLogin(t, e, team, outsider, "outsider")

	content := "# project owners\n/docs/ @alice\n/internal/ " + member.email + "\n/private/ @outsider\n*.go @alice\n"
	path := "/coordination/projects/" + repoID + "/ownership/import/preview"
	status, body := taskCall(e, member.key, "codex:member", "POST", path, map[string]any{
		"source": ".github/CODEOWNERS", "content": content,
	})
	e.must(403, status, body, "deny member preview")

	status, body = taskCall(e, owner.key, "codex:owner", "POST", path, map[string]any{
		"source": ".github/CODEOWNERS", "content": content,
	})
	e.must(200, status, body, "preview CODEOWNERS import")
	var preview struct {
		PreviewHash string `json:"preview_hash"`
		Mapped      []struct {
			PathPrefix  string    `json:"path_prefix"`
			OwnerUserID uuid.UUID `json:"owner_user_id"`
		} `json:"mapped"`
		Unmapped []struct {
			Owner string `json:"owner"`
		} `json:"unmapped"`
		Unsupported []struct {
			Pattern string `json:"pattern"`
		} `json:"unsupported"`
	}
	if err := json.Unmarshal(body, &preview); err != nil {
		t.Fatal(err)
	}
	if preview.PreviewHash == "" || len(preview.Mapped) != 2 || len(preview.Unmapped) != 1 || len(preview.Unsupported) != 1 {
		t.Fatalf("preview = %+v", preview)
	}
	if preview.Unmapped[0].Owner != "@outsider" || preview.Unsupported[0].Pattern != "*.go" {
		t.Fatalf("unmapped/unsupported report = %+v / %+v", preview.Unmapped, preview.Unsupported)
	}
	for _, rule := range preview.Mapped {
		if rule.OwnerUserID != member.user {
			t.Fatalf("mapped owner = %s, want project member %s", rule.OwnerUserID, member.user)
		}
	}

	applyPath := "/coordination/projects/" + repoID + "/ownership/import/apply"
	status, body = taskCall(e, owner.key, "codex:owner", "POST", applyPath, map[string]any{
		"source": ".github/CODEOWNERS", "content": content,
	})
	e.must(409, status, body, "require matching preview hash before apply")
	status, body = taskCall(e, owner.key, "codex:owner", "POST", applyPath, map[string]any{
		"source": ".github/CODEOWNERS", "content": content, "preview_hash": preview.PreviewHash,
	})
	e.must(200, status, body, "apply CODEOWNERS import")
	status, body = taskCall(e, member.key, "codex:member", "GET", "/coordination/projects/"+repoID+"/ownership", nil)
	e.must(200, status, body, "list imported path owners")
	var owners struct {
		Owners []store.CoordinationPathOwner `json:"owners"`
	}
	if err := json.Unmarshal(body, &owners); err != nil {
		t.Fatal(err)
	}
	if len(owners.Owners) != 2 {
		t.Fatalf("imported owners = %+v", owners.Owners)
	}
	var audited int
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT count(*) FROM audit_log WHERE action='coordination.ownership.import'`).Scan(&audited); err != nil {
		t.Fatal(err)
	}
	if audited != 1 {
		t.Fatalf("CODEOWNERS import audit rows = %d, want 1", audited)
	}
}
