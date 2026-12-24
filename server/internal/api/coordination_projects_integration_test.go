// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"net/url"
	"testing"

	"github.com/memrohq/memro/server/internal/store"
)

func registerSharedCoordinationProject(t *testing.T, e *env, owner teammate) string {
	t.Helper()
	repoID := store.NormalizeRepoID("https://github.com/memrohq/memro.git")
	status, body := taskCall(e, owner.key, "codex:project-owner", "PUT", "/coordination/projects/"+repoID, map[string]any{
		"canonical_repo": "https://github.com/memrohq/memro.git", "sharing_enabled": true,
		"aliases": []string{"https://github.com/acme/memro-mirror.git"},
	})
	e.must(200, status, body, "register shared coordination project")
	return repoID
}

func grantCoordinationProject(t *testing.T, e *env, owner teammate, repoID string, user teammate, allow bool) {
	t.Helper()
	method := "PUT"
	if !allow {
		method = "DELETE"
	}
	status, body := taskCall(e, owner.key, "codex:project-owner", method,
		"/coordination/projects/"+repoID+"/members/"+user.user.String(), nil)
	e.must(200, status, body, "change coordination project membership")
}

func TestProjectDirectClaimAndSyncedPresenceShareOneScope(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	repoID := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repoID, member, true)

	status, body := taskCall(e, member.key, "codex:member", "POST", "/coordination/sync", map[string]any{
		"machine_id": "machine-b", "project_ids": []string{repoID},
		"leases": []map[string]any{{"resource": "memro/cli/a.js", "session": "codex:member", "repo_id": repoID, "repo_name": "memro"}},
	})
	e.must(200, status, body, "sync member machine presence")

	status, body = taskCall(e, owner.key, "codex:project-owner", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/cli/a.js", "repo_id": repoID, "repo_name": "memro",
	})
	e.must(200, status, body, "claim path overlapping synced presence")
	var claim struct {
		Granted   bool `json:"granted"`
		Elsewhere []struct {
			Machine  string `json:"machine"`
			Session  string `json:"session"`
			Resource string `json:"resource"`
		} `json:"elsewhere"`
	}
	if err := json.Unmarshal(body, &claim); err != nil {
		t.Fatal(err)
	}
	if !claim.Granted || len(claim.Elsewhere) != 1 || claim.Elsewhere[0].Machine != "machine-b" || claim.Elsewhere[0].Session != "codex:member" {
		t.Fatalf("direct claim did not observe synced project presence: %+v", claim)
	}
}

func TestProjectRegistrationMovesIdentifiedActiveTeamHold(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	repoID := store.NormalizeRepoID("https://github.com/memrohq/memro.git")

	status, body := taskCall(e, owner.key, "codex:before-register", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/cli/b.js", "repo_id": repoID, "repo_name": "memro",
	})
	e.must(200, status, body, "claim before project registration")
	status, body = taskCall(e, owner.key, "codex:project-owner", "PUT", "/coordination/projects/"+repoID, map[string]any{
		"canonical_repo": "https://github.com/memrohq/memro.git", "sharing_enabled": true,
	})
	e.must(200, status, body, "register project and move existing hold")
	grantCoordinationProject(t, e, owner, repoID, member, true)

	status, body = taskCall(e, member.key, "codex:after-register", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/cli/b.js", "repo_id": repoID, "repo_name": "memro",
	})
	e.must(200, status, body, "claim after project registration")
	var claim struct {
		Granted       bool   `json:"granted"`
		HolderSession string `json:"holder_session"`
	}
	if err := json.Unmarshal(body, &claim); err != nil {
		t.Fatal(err)
	}
	if claim.Granted || claim.HolderSession != "codex:before-register" {
		t.Fatalf("pre-registration hold was orphaned: %+v", claim)
	}
}

func TestProjectRegistrationMovesExistingSyncedPresence(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	repoID := store.NormalizeRepoID("https://github.com/memrohq/memro.git")
	status, body := taskCall(e, owner.key, "codex:before-register", "POST", "/coordination/sync", map[string]any{
		"machine_id": "machine-before-register", "leases": []map[string]any{{
			"resource": "memro/cli/presence.js", "session": "codex:remote", "repo_id": repoID, "repo_name": "memro",
		}},
	})
	e.must(200, status, body, "sync presence before registration")
	status, body = taskCall(e, owner.key, "codex:project-owner", "PUT", "/coordination/projects/"+repoID, map[string]any{
		"canonical_repo": "https://github.com/memrohq/memro.git", "sharing_enabled": true,
	})
	e.must(200, status, body, "register project and move existing presence")
	grantCoordinationProject(t, e, owner, repoID, member, true)
	status, body = taskCall(e, member.key, "codex:after-register", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/cli/presence.js", "repo_id": repoID, "repo_name": "memro",
	})
	e.must(200, status, body, "claim overlapping migrated presence")
	var claim struct {
		Granted   bool `json:"granted"`
		Elsewhere []struct {
			Machine string `json:"machine"`
			Session string `json:"session"`
		} `json:"elsewhere"`
	}
	if err := json.Unmarshal(body, &claim); err != nil {
		t.Fatal(err)
	}
	if !claim.Granted || len(claim.Elsewhere) != 1 || claim.Elsewhere[0].Machine != "machine-before-register" || claim.Elsewhere[0].Session != "codex:remote" {
		t.Fatalf("pre-registration presence was orphaned: %+v", claim)
	}
}

func TestProjectMembershipBlocksAndRevokesClaimAndBoard(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	outsider := e.person("member", team)
	repoID := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repoID, member, true)

	path := "/coordination/board?repo_id=" + url.QueryEscape(repoID)
	status, body := taskCall(e, outsider.key, "codex:outsider", "GET", path, nil)
	e.must(403, status, body, "non-member project board read")
	status, body = taskCall(e, outsider.key, "codex:outsider", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/cli/c.js", "repo_id": repoID, "repo_name": "memro",
	})
	e.must(403, status, body, "non-member project claim")

	status, body = taskCall(e, member.key, "codex:member", "GET", path, nil)
	e.must(200, status, body, "granted member project board read")
	grantCoordinationProject(t, e, owner, repoID, member, false)
	status, body = taskCall(e, member.key, "codex:member", "GET", path, nil)
	e.must(403, status, body, "revoked member project board read")
	status, body = taskCall(e, member.key, "codex:member", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/cli/d.js", "repo_id": repoID, "repo_name": "memro",
	})
	e.must(403, status, body, "revoked member project claim")
}

func TestCoordinationSyncSkipsRevokedProjectAndKeepsTeamPresence(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	repoID := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repoID, member, true)

	status, body := taskCall(e, member.key, "codex:member", "POST", "/coordination/sync", map[string]any{
		"machine_id": "machine-sync", "project_ids": []string{repoID},
		"leases": []map[string]any{
			{"resource": "agents/codex:member", "session": "codex:member"},
			{"resource": "memro/private.js", "session": "codex:member", "repo_id": repoID, "repo_name": "memro"},
		},
	})
	e.must(200, status, body, "initial project sync")
	grantCoordinationProject(t, e, owner, repoID, member, false)

	status, body = taskCall(e, member.key, "codex:member", "POST", "/coordination/sync", map[string]any{
		"machine_id": "machine-sync", "project_ids": []string{repoID},
		"leases": []map[string]any{
			{"resource": "agents/codex:member", "session": "codex:member"},
			{"resource": "memro/private.js", "session": "codex:member", "repo_id": repoID, "repo_name": "memro"},
		},
		"history": []map[string]any{{"resource": "memro/old.js", "session": "codex:member", "repo_id": repoID}},
		"events":  []map[string]any{{"session": "codex:member", "outcome": "warn", "resource": "memro/private.js", "repo_id": repoID}},
	})
	e.must(200, status, body, "sync skips revoked project and retains team presence")
	var sync struct {
		DeniedRepoIDs  []string `json:"denied_repo_ids"`
		ProjectRepoIDs []string `json:"project_repo_ids"`
		Presence       []struct {
			Machine  string `json:"machine"`
			Resource string `json:"resource"`
		} `json:"presence"`
	}
	if err := json.Unmarshal(body, &sync); err != nil {
		t.Fatal(err)
	}
	if len(sync.DeniedRepoIDs) != 1 || sync.DeniedRepoIDs[0] != repoID || len(sync.ProjectRepoIDs) != 0 {
		t.Fatalf("revoked project response = %+v", sync)
	}
	for _, row := range sync.Presence {
		if row.Machine == "machine-sync" && row.Resource == "memro/private.js" {
			t.Fatalf("revoked project presence leaked into sync response: %+v", row)
		}
	}
	status, body = taskCall(e, owner.key, "codex:project-owner", "GET", "/coordination/active", nil)
	e.must(200, status, body, "read team presence after revoked project sync")
	var teamBoard struct {
		Claims []struct {
			Machine  string `json:"machine"`
			Resource string `json:"resource"`
		} `json:"claims"`
	}
	if err := json.Unmarshal(body, &teamBoard); err != nil {
		t.Fatal(err)
	}
	foundTeamPresence := false
	for _, row := range teamBoard.Claims {
		if row.Machine == "machine-sync" && row.Resource == "agents/codex:member" {
			foundTeamPresence = true
		}
	}
	if !foundTeamPresence {
		t.Fatalf("team presence was dropped with project rows: %+v", teamBoard.Claims)
	}
	status, body = taskCall(e, owner.key, "codex:project-owner", "GET", "/coordination/active?repo_id="+repoID, nil)
	e.must(200, status, body, "read project presence after revoked sync")
	var projectBoard struct {
		Claims []struct {
			Machine string `json:"machine"`
		} `json:"claims"`
	}
	if err := json.Unmarshal(body, &projectBoard); err != nil {
		t.Fatal(err)
	}
	for _, row := range projectBoard.Claims {
		if row.Machine == "machine-sync" {
			t.Fatalf("revoked machine still appears on project board: %+v", projectBoard.Claims)
		}
	}
}
