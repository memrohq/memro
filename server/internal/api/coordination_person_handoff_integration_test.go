// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/memrohq/memro/server/internal/store"
)

func TestProjectPersonHandoffMovesTasksAndHoldsAndNotifiesReceiver(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	receiver := e.person("member", team)
	repoID := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repoID, receiver, true)
	status, body := taskCall(e, owner.key, "codex:owner", "PUT", "/coordination/projects/"+repoID+"/ownership", map[string]any{"resource": "memro/cli", "owner_user_id": receiver.user.String()})
	e.must(200, status, body, "set receiver as path owner")
	status, body = taskCall(e, owner.key, "codex:owner", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "handoff task " + fmt.Sprint(t.Name()), "brief": "handoff context test", "paths": []string{"memro/cli/a.go"}, "assignee": "codex:owner"})
	e.must(201, status, body, "create source task")
	var task struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(body, &task); err != nil {
		t.Fatal(err)
	}
	status, body = taskCall(e, owner.key, "codex:owner", "POST", "/coordination/claim", map[string]any{"resource": "memro/cli/a.go", "repo_id": repoID, "repo_name": "memro", "intent": "updating source"})
	e.must(200, status, body, "claim source hold")
	summary := "Finish the CLI path and preserve the test coverage."
	status, body = taskCall(e, owner.key, "codex:owner", "POST", "/coordination/projects/"+repoID+"/handoffs", map[string]any{"summary": summary})
	e.must(200, status, body, "handoff person work")
	var result struct {
		Handoff struct {
			TaskCount int    `json:"task_count"`
			HoldCount int    `json:"hold_count"`
			Summary   string `json:"summary"`
		} `json:"handoff"`
		Suggested string `json:"suggested_receiver_id"`
	}
	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatal(err)
	}
	if result.Handoff.TaskCount != 1 || result.Handoff.HoldCount != 1 || result.Handoff.Summary != summary || result.Suggested != receiver.user.String() {
		t.Fatalf("handoff result = %+v", result)
	}
	status, body = taskCall(e, owner.key, "codex:owner", "GET", "/coordination/tasks/"+task.ID, nil)
	e.must(200, status, body, "read handed-off task")
	var assigned struct {
		Assignee string `json:"assignee"`
	}
	if err := json.Unmarshal(body, &assigned); err != nil {
		t.Fatal(err)
	}
	if assigned.Assignee != "person:"+receiver.user.String() {
		t.Fatalf("task assignee = %q", assigned.Assignee)
	}
	status, body = taskCall(e, receiver.key, "codex:receiver", "GET", "/coordination/projects/"+repoID+"/handoffs", nil)
	e.must(200, status, body, "receiver reads handoff notice")
	var notices struct {
		Notifications []struct {
			Summary   string `json:"summary"`
			TaskCount int    `json:"task_count"`
			HoldCount int    `json:"hold_count"`
		} `json:"notifications"`
	}
	if err := json.Unmarshal(body, &notices); err != nil {
		t.Fatal(err)
	}
	if len(notices.Notifications) != 1 || notices.Notifications[0].Summary != summary || notices.Notifications[0].TaskCount != 1 || notices.Notifications[0].HoldCount != 1 {
		t.Fatalf("receiver notifications = %+v", notices)
	}
	status, body = taskCall(e, owner.key, "codex:owner", "GET", "/coordination/projects/"+repoID+"/handoffs", nil)
	e.must(200, status, body, "sender cannot read receiver inbox")
	if err := json.Unmarshal(body, &notices); err != nil {
		t.Fatal(err)
	}
	if len(notices.Notifications) != 0 {
		t.Fatalf("sender saw receiver notifications: %+v", notices)
	}
	status, body = taskCall(e, receiver.key, "codex:receiver", "POST", "/coordination/claim", map[string]any{"resource": "memro/cli/a.go", "repo_id": repoID, "repo_name": "memro"})
	e.must(200, status, body, "receiver claims handed-off hold")
	var claim struct {
		Granted bool `json:"granted"`
	}
	if err := json.Unmarshal(body, &claim); err != nil {
		t.Fatal(err)
	}
	if !claim.Granted {
		t.Fatalf("receiver claim = %+v", claim)
	}
}

func TestProjectPersonHandoffLeavesPoolAndOtherSessionTasksAssigned(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	receiver := e.person("member", team)
	repoID := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repoID, receiver, true)

	create := func(actor teammate, session, title, assignee string) string {
		t.Helper()
		status, body := taskCall(e, actor.key, session, "POST", "/coordination/tasks", map[string]any{
			"repo": "memro", "title": title, "brief": "check assignment ownership", "assignee": assignee, "allow_duplicate": true,
		})
		e.must(201, status, body, "create assignment test task")
		var task struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(body, &task); err != nil {
			t.Fatal(err)
		}
		return task.ID
	}
	owned := create(owner, "codex:owner", "own session task", "codex:owner")
	pool := create(owner, "codex:owner", "pool task", "any:codex")
	otherSession := create(owner, "codex:owner", "other session task", "codex:someone-else")
	personAssigned := create(receiver, "codex:receiver", "person assigned task", "person:"+owner.user.String())

	status, body := taskCall(e, owner.key, "codex:owner", "POST", "/coordination/projects/"+repoID+"/handoffs", map[string]any{
		"to_user_id": receiver.user.String(), "summary": "Transfer only personally owned assignments.",
	})
	e.must(200, status, body, "handoff only personally owned tasks")
	var result struct {
		Handoff struct {
			TaskCount int `json:"task_count"`
		} `json:"handoff"`
	}
	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatal(err)
	}
	if result.Handoff.TaskCount != 2 {
		t.Fatalf("handed off %d tasks, want own-session and person-assigned tasks only", result.Handoff.TaskCount)
	}
	for id, want := range map[string]string{
		owned: "person:" + receiver.user.String(), personAssigned: "person:" + receiver.user.String(),
		pool: "any:codex", otherSession: "codex:someone-else",
	} {
		status, body = taskCall(e, owner.key, "codex:owner", "GET", "/coordination/tasks/"+id, nil)
		e.must(200, status, body, "verify task assignment after person handoff")
		var task struct {
			Assignee string `json:"assignee"`
		}
		if err := json.Unmarshal(body, &task); err != nil {
			t.Fatal(err)
		}
		if task.Assignee != want {
			t.Errorf("task %s assignee = %q, want %q", id, task.Assignee, want)
		}
	}
}

func TestProjectOwnershipLookupsDropRevokedPathOwner(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	repoID := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repoID, member, true)
	status, body := taskCall(e, owner.key, "codex:owner", "PUT", "/coordination/projects/"+repoID+"/ownership", map[string]any{"resource": "memro/private", "owner_user_id": member.user.String()})
	e.must(200, status, body, "set path owner")
	grantCoordinationProject(t, e, owner, repoID, member, false)
	status, body = taskCall(e, owner.key, "codex:owner", "GET", "/coordination/projects/"+repoID+"/ownership", nil)
	e.must(200, status, body, "list after owner access revoked")
	var listed struct {
		Owners []store.CoordinationPathOwner `json:"owners"`
	}
	if err := json.Unmarshal(body, &listed); err != nil {
		t.Fatal(err)
	}
	if len(listed.Owners) != 0 {
		t.Fatalf("stale owners remain: %+v", listed.Owners)
	}
	status, body = taskCall(e, owner.key, "codex:owner", "GET", "/coordination/projects/"+repoID+"/ownership?resource=memro/private/a.go", nil)
	e.must(200, status, body, "resolve after owner access revoked")
	var resolved struct {
		Owner *store.CoordinationPathOwner `json:"owner"`
	}
	if err := json.Unmarshal(body, &resolved); err != nil {
		t.Fatal(err)
	}
	if resolved.Owner != nil {
		t.Fatalf("revoked owner resolved: %+v", resolved.Owner)
	}
}
