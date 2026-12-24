// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"

	"github.com/memrohq/memro/server/internal/store"
)

func TestProjectRegistrationAndGrantsLeaveCoordinationInTeamScope(t *testing.T) {
	e := setup(t)
	teamID, owner := e.newTeam()
	member := e.person("member", teamID)
	outsider := e.person("member", teamID)
	repoID := store.NormalizeRepoID("https://github.com/memrohq/memro.git")
	projectURL := "/coordination/projects/" + repoID

	status, body := taskCall(e, owner.key, "codex:owner", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/cli/a.js", "repo_id": repoID, "repo_name": "memro",
	})
	e.must(200, status, body, "claim project path before registration")

	status, body = taskCall(e, owner.key, "codex:owner", "PUT", projectURL, map[string]any{
		"canonical_repo": "https://github.com/memrohq/memro.git",
	})
	e.must(200, status, body, "register private project")

	status, body = taskCall(e, owner.key, "codex:owner", "PUT", projectURL, map[string]any{
		"canonical_repo": "https://github.com/memrohq/memro.git", "sharing_enabled": true,
		"aliases": []string{"https://github.com/acme/memro-mirror.git"},
	})
	e.must(200, status, body, "enable project sharing")
	status, body = taskCall(e, owner.key, "codex:owner", "PUT", projectURL+"/members/"+member.user.String(), nil)
	e.must(200, status, body, "grant project member")

	status, body = taskCall(e, member.key, "codex:member", "POST", "/coordination/check", map[string]any{
		"resource": "memro/cli/a.js", "repo_id": "https://github.com/acme/memro-mirror.git", "repo_name": "memro",
	})
	e.must(200, status, body, "check owner claim through approved alias")
	var check struct {
		Decision string         `json:"decision"`
		Details  map[string]any `json:"details"`
	}
	if err := json.Unmarshal(body, &check); err != nil {
		t.Fatal(err)
	}
	if check.Decision != "block" || check.Details["session"] != "codex:owner" {
		t.Fatalf("team-scope check = %+v, want unavailable held by owner", check)
	}

	status, body = taskCall(e, outsider.key, "codex:outsider", "GET", "/coordination/active", nil)
	e.must(200, status, body, "outsider reads unchanged team coordination")
	var active struct {
		Leases []struct {
			Resource string `json:"resource"`
		} `json:"leases"`
	}
	if err := json.Unmarshal(body, &active); err != nil {
		t.Fatal(err)
	}
	if len(active.Leases) != 1 || active.Leases[0].Resource != "memro/cli/a.js" {
		t.Fatalf("registered project split an existing team claim: %+v", active.Leases)
	}

	status, body = taskCall(e, owner.key, "codex:owner", "DELETE", projectURL+"/members/"+member.user.String(), nil)
	e.must(200, status, body, "revoke project member")
	var grant struct {
		Allowed bool `json:"allowed"`
	}
	if err := json.Unmarshal(body, &grant); err != nil {
		t.Fatal(err)
	}
	if grant.Allowed {
		t.Fatal("revoked project membership still reports allowed")
	}
}
