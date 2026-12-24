// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"
)

func TestProjectPathOwnershipUsesMostSpecificRuleAndChecksAccess(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	outsider := e.person("member", team)
	repoID := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repoID, member, true)

	status, body := taskCall(e, owner.key, "codex:owner", "PUT", "/coordination/projects/"+repoID+"/ownership", map[string]any{
		"resource": "memro/cli", "owner_user_id": member.user.String(),
	})
	e.must(200, status, body, "set path owner")
	status, body = taskCall(e, owner.key, "codex:owner", "PUT", "/coordination/projects/"+repoID+"/ownership", map[string]any{
		"resource": "memro/cli/private", "owner_user_id": owner.user.String(),
	})
	e.must(200, status, body, "set more specific path owner")

	status, body = taskCall(e, member.key, "codex:member", "GET", "/coordination/projects/"+repoID+"/ownership?resource=memro/cli/private/a.go", nil)
	e.must(200, status, body, "read path owner as project member")
	var resolved struct {
		Owner *struct {
			PathPrefix  string    `json:"path_prefix"`
			OwnerUserID uuid.UUID `json:"owner_user_id"`
		} `json:"owner"`
	}
	if err := json.Unmarshal(body, &resolved); err != nil {
		t.Fatal(err)
	}
	if resolved.Owner == nil || resolved.Owner.PathPrefix != "cli/private" || resolved.Owner.OwnerUserID != owner.user {
		t.Fatalf("most-specific owner = %+v", resolved.Owner)
	}
	status, body = taskCall(e, member.key, "codex:member", "GET", "/coordination/projects/"+repoID+"/ownership", nil)
	e.must(200, status, body, "list path owners as project member")
	var listed struct {
		Owners []struct {
			PathPrefix string `json:"path_prefix"`
		} `json:"owners"`
	}
	if err := json.Unmarshal(body, &listed); err != nil {
		t.Fatal(err)
	}
	if len(listed.Owners) != 2 {
		t.Fatalf("listed path owners = %+v", listed.Owners)
	}

	status, body = taskCall(e, owner.key, "codex:owner", "DELETE", "/coordination/projects/"+repoID+"/ownership", map[string]any{
		"resource": "memro/cli/private",
	})
	e.must(200, status, body, "remove specific path owner")
	status, body = taskCall(e, member.key, "codex:member", "GET", "/coordination/projects/"+repoID+"/ownership?resource=memro/cli/private/a.go", nil)
	e.must(200, status, body, "resolve parent after removing specific owner")
	if err := json.Unmarshal(body, &resolved); err != nil {
		t.Fatal(err)
	}
	if resolved.Owner == nil || resolved.Owner.PathPrefix != "cli" || resolved.Owner.OwnerUserID != member.user {
		t.Fatalf("parent owner after delete = %+v", resolved.Owner)
	}

	status, body = taskCall(e, outsider.key, "codex:outsider", "GET", "/coordination/projects/"+repoID+"/ownership", nil)
	e.must(403, status, body, "deny non-member ownership read")
	status, body = taskCall(e, member.key, "codex:member", "PUT", "/coordination/projects/"+repoID+"/ownership", map[string]any{
		"resource": "memro/cli/a.go", "owner_user_id": member.user.String(),
	})
	e.must(403, status, body, "deny non-admin ownership write")
}
