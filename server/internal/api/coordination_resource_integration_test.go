package api_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestCoordinationScopedResourceAndSessionValidation(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()

	status, body := taskCall(e, owner.key, "codex:task-setup", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "Known repository", "brief": "register the repo in this scope",
	})
	e.must(201, status, body, "create task to establish scoped repo name")

	status, body = taskCall(e, owner.key, "codex", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/server/bare.go",
	})
	if status != 400 || !strings.Contains(string(body), "session_id must include a session identifier") {
		t.Fatalf("bare codex claim = %d %s; want 400 with a session_id message", status, body)
	}
	status, body = taskCall(e, owner.key, "claude-code", "POST", "/coordination/intent", map[string]any{
		"resource": "plans/memro/test", "intent": "test plan",
	})
	if status != 400 || !strings.Contains(string(body), "session_id must include a session identifier") {
		t.Fatalf("bare claude-code intent = %d %s; want 400 with a session_id message", status, body)
	}

	for _, session := range []string{"plan:feedbeef", "user"} {
		status, body = taskCall(e, owner.key, session, "POST", "/coordination/intent", map[string]any{
			"resource": "plans/memro/" + session, "intent": "valid non-tool session",
		})
		e.must(200, status, body, "preserve "+session+" session")
	}

	resource := "memrohq/memro/server/conflicts.js"
	status, body = taskCall(e, owner.key, "codex:owner-form", "POST", "/coordination/claim", map[string]any{
		"resource": resource, "intent": "edit from owner-qualified path",
	})
	e.must(200, status, body, "claim owner-qualified resource")
	var first claimResponse
	if err := json.Unmarshal(body, &first); err != nil || !first.Granted {
		t.Fatalf("first claim = %s, err=%v", body, err)
	}

	var stored string
	if err := e.st.Pool.QueryRow(t.Context(), `SELECT resource FROM coordination_leases WHERE scope_key=$1 AND holder_session=$2`, "team:"+team.String(), "codex:owner-form").Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if stored != "memro/server/conflicts.js" {
		t.Fatalf("stored resource = %q, want canonical repo-relative path", stored)
	}

	status, body = taskCall(e, owner.key, "claude-code:short-form", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/server/conflicts.js", "intent": "edit from short repo path",
	})
	e.must(200, status, body, "claim short repo-relative resource")
	var second claimResponse
	if err := json.Unmarshal(body, &second); err != nil || second.Granted || second.HolderSession != "codex:owner-form" {
		t.Fatalf("short-form claim should conflict with owner-form claim: %s, err=%v", body, err)
	}

	_, err := e.st.ClaimLease(t.Context(), "team:"+team.String(), "memrohq/memro/server/legacy.go", "legacy-agent", "codex:legacy", "old-format lease", time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	status, body = taskCall(e, owner.key, "claude-code:new-format", "POST", "/coordination/claim", map[string]any{
		"resource": "memro/server/legacy.go", "intent": "same file in canonical form",
	})
	e.must(200, status, body, "claim against old owner-qualified lease")
	var legacyConflict claimResponse
	if err := json.Unmarshal(body, &legacyConflict); err != nil || legacyConflict.Granted || legacyConflict.HolderSession != "codex:legacy" {
		t.Fatalf("canonical claim should see old owner-qualified lease: %s, err=%v", body, err)
	}
	status, body = taskCall(e, owner.key, "cursor:legacy-check", "POST", "/coordination/check", map[string]any{
		"resource": "memro/server/legacy.go",
	})
	e.must(200, status, body, "check canonical path against old owner-qualified lease")
	var legacyCheck checkResponse
	if err := json.Unmarshal(body, &legacyCheck); err != nil || legacyCheck.Decision != "block" {
		t.Fatalf("canonical check missed old owner-qualified lease: %s, err=%v", body, err)
	}

	status, body = taskCall(e, owner.key, "cursor:check", "POST", "/coordination/check", map[string]any{
		"resource": "memrohq/memro/server/conflicts.js",
	})
	e.must(200, status, body, "check owner-qualified path against normalized claim")
	var checked checkResponse
	if err := json.Unmarshal(body, &checked); err != nil || checked.Decision != "block" {
		t.Fatalf("owner-qualified check = %s, err=%v; want block", body, err)
	}
}
