// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

func TestTaskRecoveryPreview(t *testing.T) {
	e := setup(t)
	f := runningRecoveryTask(e)
	ctx := context.Background()
	id := strings.TrimPrefix(f.path, "/coordination/tasks/")
	var scope string
	if err := e.st.Pool.QueryRow(ctx, "SELECT scope_key FROM coordination_tasks WHERE id=$1", id).Scan(&scope); err != nil {
		t.Fatal(err)
	}
	preview := func(want string) {
		t.Helper()
		code, b := taskCall(e, f.owner.key, "codex:lead", "GET", f.path+"/recover", nil)
		e.must(200, code, b, "preview")
		var p struct {
			Assessment string
			Attempt    string `json:"attempt_id"`
			Retry      bool   `json:"suggest_retry"`
		}
		if json.Unmarshal(b, &p) != nil || p.Assessment != want || p.Attempt != f.attempt || p.Retry != (want == "likely_abandoned") || strings.Contains(string(b), "private") {
			t.Fatalf("want %s, got %s", want, b)
		}
	}
	preview("not_expired")
	_, other := e.newTeam()
	code, b := taskCall(e, other.key, "codex:lead", "GET", f.path+"/recover", nil)
	e.must(404, code, b, "other team")
	f.expire(e)
	preview("check_worker")
	row := store.Presence{Session: "codex:worker", Resource: "agents/codex:worker", Intent: "private"}
	end := func(at time.Time, machine string) {
		t.Helper()
		row.Status, _ = json.Marshal(map[string]any{"state": "crashed", "machine": machine, "event_at_ms": at.UnixMilli()})
		if err := e.st.RecordAgentHistory(ctx, scope, "fixture", []store.Presence{row}); err != nil {
			t.Fatal(err)
		}
	}
	end(time.Now().Add(-time.Hour), "host-a")
	preview("check_worker")
	end(time.Now(), "host-b")
	preview("check_worker")
	end(time.Now(), "host-a")
	preview("likely_abandoned")
	if _, err := e.st.Pool.Exec(ctx, `UPDATE coordination_tasks SET retry_policy='{"max_attempts":1}' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	preview("review_manually")
	if _, err := e.st.Pool.Exec(ctx, `UPDATE coordination_tasks SET retry_policy='{"max_attempts":2}' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	if err := e.st.ReplacePresence(ctx, scope, "host-a", []store.Presence{{Session: row.Session, Resource: "memro/private.go", Since: time.Now()}}); err != nil {
		t.Fatal(err)
	}
	preview("check_worker")
	if err := e.st.ReplacePresence(ctx, scope, "host-a", nil); err != nil {
		t.Fatal(err)
	}
	preview("likely_abandoned")
	if _, err := e.st.AppendWorkingMemory(ctx, scope, id, "memro", []store.WorkingLine{{Session: row.Session, Kind: "step", Text: "private", At: time.Now()}}); err != nil {
		t.Fatal(err)
	}
	preview("check_worker")
	code, b = f.recover(e, "retry")
	e.must(200, code, b, "explicit human retry")
	f.checkHistory(e, "ready")
}

func TestTaskRecoveryPreviewRequiresProjectAccessAndPreservesQuestions(t *testing.T) {
	e := setup(t)
	f := runningRecoveryTask(e)
	member := e.person("member", f.team)
	repo := registerSharedCoordinationProject(t, e, f.owner)
	id := strings.TrimPrefix(f.path, "/coordination/tasks/")
	if _, err := e.st.Pool.Exec(context.Background(), "UPDATE coordination_tasks SET repo=$1 WHERE id=$2", repo, id); err != nil {
		t.Fatal(err)
	}
	code, b := f.worker(e, "/question", map[string]any{"text": "private question", "kind": "approval"})
	e.must(200, code, b, "ask")
	f.expire(e)
	grantCoordinationProject(t, e, f.owner, repo, member, true)
	code, b = taskCall(e, member.key, "codex:member", "GET", f.path+"/recover", nil)
	e.must(200, code, b, "member preview")
	var p store.RecoveryPreview
	if json.Unmarshal(b, &p) != nil || p.Assessment != "review_manually" || p.SuggestRetry || strings.Contains(string(b), "private") {
		t.Fatalf("unexpected question preview %s", b)
	}
	grantCoordinationProject(t, e, f.owner, repo, member, false)
	code, b = taskCall(e, member.key, "codex:member", "GET", f.path+"/recover", nil)
	e.must(403, code, b, "revoked preview")
	code, b = f.recover(e, "resume")
	e.must(200, code, b, "resume")
	if task := recoveryTaskView(t, b); task.State != "waiting_for_input" || task.Question == nil || task.Question.Text != "private question" {
		t.Fatal("question was lost")
	}
}

func TestTaskRecoveryPreviewSupervisedSession(t *testing.T) {
	e := setup(t)
	f := runningRecoveryTask(e)
	ctx := context.Background()
	id := strings.TrimPrefix(f.path, "/coordination/tasks/")
	var scope string
	if err := e.st.Pool.QueryRow(ctx, "SELECT scope_key FROM coordination_tasks WHERE id=$1", id).Scan(&scope); err != nil {
		t.Fatal(err)
	}
	child := store.Presence{Session: "codex:child", Resource: "agents/codex:child"}
	terminal := func(attempt string) {
		t.Helper()
		child.Status, _ = json.Marshal(map[string]any{"state": "stopped", "machine": "host-a", "event_at_ms": time.Now().UnixMilli(), "task_id": id, "attempt_id": attempt})
		code, body := taskCall(e, f.owner.key, "codex:sync", "POST", "/coordination/sync", map[string]any{
			"machine_id": "host-a", "history": []store.Presence{child},
		})
		e.must(200, code, body, "sync terminal child")
	}
	preview := func(want bool) {
		t.Helper()
		code, b := taskCall(e, f.owner.key, "codex:lead", "GET", f.path+"/recover", nil)
		e.must(200, code, b, "child preview")
		var p store.RecoveryPreview
		if json.Unmarshal(b, &p) != nil || p.SuggestRetry != want {
			t.Fatalf("want suggestion %v, got %s", want, b)
		}
	}
	if err := e.st.AddCoordinationEvents(ctx, scope, "fixture", []store.CoordinationEvent{{TaskID: &id, AttemptID: &f.attempt, Outcome: "unclaimed-write", Session: child.Session, Tool: "codex"}}); err != nil {
		t.Fatal(err)
	}
	f.expire(e)
	terminal("att_other")
	preview(false)
	terminal(f.attempt)
	preview(false)
	if _, err := e.st.Pool.Exec(ctx, "UPDATE coordination_events SET created_at=NOW()-interval '11 minutes' WHERE task_id=$1", id); err != nil {
		t.Fatal(err)
	}
	preview(true)
	if err := e.st.ReplacePresence(ctx, scope, "host-a", []store.Presence{{Session: child.Session, Resource: "memro/a.go", Since: time.Now()}}); err != nil {
		t.Fatal(err)
	}
	preview(false)
}

func TestRecoveryPreviewHookWriteWithoutTaskIDs(t *testing.T) {
	for _, project := range []bool{false, true} {
		name := "direct"
		if project {
			name = "project sync"
		}
		t.Run(name, func(t *testing.T) {
			e := setup(t)
			f := runningRecoveryTask(e)
			id := strings.TrimPrefix(f.path, "/coordination/tasks/")
			repo := ""
			if project {
				repo = registerSharedCoordinationProject(t, e, f.owner)
				if _, err := e.st.Pool.Exec(t.Context(), "UPDATE coordination_tasks SET repo=$1 WHERE id=$2", repo, id); err != nil {
					t.Fatal(err)
				}
			}
			const child = "codex:child"
			send := func(session string) {
				t.Helper()
				event := map[string]any{"session": session, "tool": "codex", "outcome": "unclaimed-write", "resource": "memro/a.go", "holder": "codex:other", "detail": ""}
				path := "/coordination/events"
				payload := map[string]any{"events": []any{event}}
				if project {
					path = "/coordination/sync"
					payload["machine_id"] = "host-a"
					event["repo_id"] = repo
				}
				code, b := taskCall(e, f.owner.key, session, "POST", path, payload)
				e.must(200, code, b, "hook event")
			}
			send("codex:unrelated")
			f.expire(e)
			terminal := map[string]any{"session": child, "resource": "agents/" + child, "repo_id": repo, "status": map[string]any{
				"state": "stopped", "machine": "host-a", "event_at_ms": time.Now().UnixMilli(), "task_id": id, "attempt_id": f.attempt}}
			code, b := taskCall(e, f.owner.key, "codex:sync", "POST", "/coordination/sync", map[string]any{"machine_id": "host-a", "history": []any{terminal}})
			e.must(200, code, b, "sync child history")
			preview := func(write bool) {
				t.Helper()
				code, b := taskCall(e, f.owner.key, "codex:lead", "GET", f.path+"/recover", nil)
				e.must(200, code, b, "preview")
				var p store.RecoveryPreview
				if json.Unmarshal(b, &p) != nil || p.RecentWrite != write || p.SuggestRetry == write {
					t.Fatalf("want recent write %v, got %s", write, b)
				}
			}
			preview(false)
			send(child)
			preview(true)
		})
	}
}
