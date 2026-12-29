// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestTaskSuggestions(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	_, outsider := e.newTeam()
	repo := registerSharedCoordinationProject(t, e, owner)
	setSharing := func(enabled bool) {
		code, body := taskCall(e, owner.key, "codex:project-owner", "PUT", "/coordination/projects/"+repo, map[string]any{
			"canonical_repo": "https://github.com/memrohq/memro.git", "sharing_enabled": true, "share_intents": enabled,
		})
		e.must(200, code, body, "sharing")
	}
	setSharing(true)
	grantCoordinationProject(t, e, owner, repo, member, true)
	code, body := taskCall(e, owner.key, "claude-code:lead", "POST", "/coordination/tasks", map[string]any{
		"repo": repo, "title": "Verify the release plan", "brief": "check dates",
	})
	e.must(201, code, body, "add")
	var task taskView
	if err := json.Unmarshal(body, &task); err != nil {
		t.Fatal(err)
	}
	path := "/coordination/tasks/" + task.ID + "?suggest=true"
	status := func(host string, used int) map[string]any {
		return map[string]any{"v": 1, "event_at_ms": time.Now().UnixMilli(), "state": "idle", "tool": "codex", "machine": host, "repo": "memro", "task": "private detail", "quota": map[string]any{"used_percent": used}}
	}
	code, body = taskCall(e, owner.key, "codex:direct", "POST", "/coordination/claim", map[string]any{
		"repo_id": repo, "resource": "agents/codex:direct", "session_id": "codex:direct", "status": status("mac", 40),
	})
	e.must(200, code, body, "direct")
	var leases []map[string]any
	for session, used := range map[string]int{"codex:synced": 12, "codex:low": 85, "codex:helper": 4} {
		row := map[string]any{"resource": "agents/" + session, "session": session, "repo_id": repo, "status": status("win", used)}
		if session == "codex:helper" {
			row["parent_session"] = "codex:synced"
		}
		leases = append(leases, row)
	}
	code, body = taskCall(e, owner.key, "codex:synced", "POST", "/coordination/sync", map[string]any{"machine_id": "machine-b", "leases": leases})
	e.must(200, code, body, "sync")
	code, body = taskCall(e, member.key, "claude-code:lead", "GET", path, nil)
	e.must(200, code, body, "suggest")
	var result struct {
		Suggestions []struct {
			Session, Machine string
			Remaining        int `json:"remaining_quota_percent"`
		} `json:"suggestions"`
	}
	if err := json.Unmarshal(body, &result); err != nil || len(result.Suggestions) != 2 || result.Suggestions[0].Session != "codex:synced" || result.Suggestions[0].Machine != "win" || result.Suggestions[0].Remaining != 88 || result.Suggestions[1].Session != "codex:direct" || strings.Contains(string(body), "private detail") {
		t.Fatalf("unexpected suggestions %s", body)
	}
	code, body = taskCall(e, owner.key, "claude-code:lead", "GET", "/coordination/tasks/"+task.ID, nil)
	e.must(200, code, body, "show")
	if err := json.Unmarshal(body, &task); err != nil || task.Assignee != "" || strings.Contains(string(body), "suggestions") {
		t.Fatalf("task changed: %s", body)
	}
	setSharing(false)
	code, body = taskCall(e, member.key, "claude-code:lead", "GET", path, nil)
	e.must(200, code, body, "private status")
	if strings.Count(string(body), `"remaining_quota_percent":null`) != 3 {
		t.Fatalf("private quota affected ranking: %s", body)
	}
	// An idle hook can arrive while the same session still owns an attempt
	// in the team scope, outside the registered project's presence scope.
	registerTaskWorker(e, owner.key, "win", "worker-win", 1)
	code, body = taskCall(e, owner.key, "claude-code:lead", "POST", "/coordination/tasks", map[string]any{
		"repo": repo, "title": "Compress archives", "brief": "pack assets", "assignee": "codex:synced",
	})
	e.must(201, code, body, "second task")
	var second taskView
	if err := json.Unmarshal(body, &second); err != nil {
		t.Fatal(err)
	}
	code, body = taskCall(e, owner.key, "codex:synced", "POST", "/coordination/tasks/"+second.ID+"/claim", map[string]any{
		"machine": "win", "session": "codex:synced", "idempotency_key": "busy-synced",
	})
	e.must(200, code, body, "claim second task")
	code, body = taskCall(e, member.key, "claude-code:lead", "GET", path, nil)
	e.must(200, code, body, "busy")
	if strings.Contains(string(body), "codex:synced") || !strings.Contains(string(body), "codex:direct") {
		t.Fatalf("busy worker suggested: %s", body)
	}
	// Expiry is normally reconciled on task reads. Suggestions must not
	// depend on a separate reader visiting the expired task first.
	if _, err := e.st.Pool.Exec(t.Context(), `UPDATE coordination_task_attempts SET lease_expires_at=now()-interval '1 second' WHERE task_id=$1`, second.ID); err != nil {
		t.Fatal(err)
	}
	code, body = taskCall(e, member.key, "claude-code:lead", "GET", path, nil)
	e.must(200, code, body, "expired attempt")
	if !strings.Contains(string(body), "codex:synced") {
		t.Fatalf("expired attempt still hides idle session: %s", body)
	}
	grantCoordinationProject(t, e, owner, repo, member, false)
	code, body = taskCall(e, member.key, "claude-code:lead", "GET", path, nil)
	e.must(403, code, body, "revoked")
	code, body = taskCall(e, outsider.key, "claude-code:lead", "GET", path, nil)
	e.must(404, code, body, "other team")
}
