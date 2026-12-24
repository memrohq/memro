// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"net/url"
	"testing"

	"github.com/memrohq/memro/server/internal/store"
)

func TestCoordinationProjectSharingScopesClaimsAndChecksMembership(t *testing.T) {
	e := setup(t)
	teamID, owner := e.newTeam()
	member := e.person("member", teamID)
	outsider := e.person("member", teamID)
	repoID := store.NormalizeRepoID("https://github.com/memrohq/memro.git")
	projectURL := "/coordination/projects/" + repoID

	status, body := taskCall(e, owner.key, "codex:owner", "PUT", projectURL, map[string]any{
		"canonical_repo": "https://github.com/memrohq/memro.git",
	})
	e.must(200, status, body, "register private project")

	status, body = taskCall(e, member.key, "codex:member", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/cli/a.js", "repo_id": repoID, "repo_name": "memro",
	})
	e.must(403, status, body, "private project rejects team member")

	status, body = taskCall(e, owner.key, "codex:owner", "PUT", projectURL, map[string]any{
		"canonical_repo": "https://github.com/memrohq/memro.git", "sharing_enabled": true,
		"aliases": []string{"https://github.com/acme/memro-mirror.git"},
	})
	e.must(200, status, body, "enable project sharing")
	status, body = taskCall(e, owner.key, "codex:owner", "PUT", projectURL+"/members/"+member.user.String(), nil)
	e.must(200, status, body, "grant project member")

	status, body = taskCall(e, owner.key, "codex:owner", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/cli/a.js", "repo_id": repoID, "repo_name": "memro",
	})
	e.must(200, status, body, "claim project path as owner")

	status, body = taskCall(e, member.key, "codex:member", "POST", "/coordination/check", map[string]any{
		"resource": "memro/cli/a.js", "repo_id": "https://github.com/acme/memro-mirror.git", "repo_name": "memro",
	})
	e.must(200, status, body, "check owner claim through approved alias")
	var check struct {
		Available     bool   `json:"available"`
		HolderSession string `json:"holder_session"`
	}
	if err := json.Unmarshal(body, &check); err != nil {
		t.Fatal(err)
	}
	if check.Available || check.HolderSession != "codex:owner" {
		t.Fatalf("project check = %+v, want unavailable held by owner", check)
	}

	status, body = taskCall(e, outsider.key, "codex:outsider", "GET", "/coordination/active?repo_id="+url.QueryEscape(repoID), nil)
	e.must(403, status, body, "outsider cannot read project claims")
	status, body = taskCall(e, outsider.key, "codex:outsider", "GET", "/coordination/active", nil)
	e.must(200, status, body, "outsider can still read ordinary team coordination")
	var active struct {
		Leases []any `json:"leases"`
	}
	if err := json.Unmarshal(body, &active); err != nil {
		t.Fatal(err)
	}
	if len(active.Leases) != 0 {
		t.Fatalf("team scope leaked %d project leases", len(active.Leases))
	}
}
