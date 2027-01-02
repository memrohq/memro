// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
)

// inbox returns the messages waiting for an agent session.
func inbox(t *testing.T, e *env, key, session string) string {
	t.Helper()
	status, body := taskCall(e, key, session, "GET", "/coordination/active?resource=inbox/"+session, nil)
	e.must(200, status, body, "read inbox")
	var active struct {
		Intents []struct {
			Intent string `json:"intent"`
		} `json:"intents"`
	}
	_ = json.Unmarshal(body, &active)
	var lines []string
	for _, it := range active.Intents {
		lines = append(lines, it.Intent)
	}
	return strings.Join(lines, "\n")
}

// Reject only this task's inbox writes in the disposable test database.
// The task row and event must roll back too, so a retry can deliver once.
func failTaskInbox(t *testing.T, e *env, id string) func() {
	t.Helper()
	return failTaskInboxFor(t, e, id, "")
}

func failTaskInboxFor(t *testing.T, e *env, id, session string) func() {
	t.Helper()
	events := func() int {
		t.Helper()
		var count int
		if err := e.st.Pool.QueryRow(t.Context(), "SELECT COUNT(*) FROM coordination_task_events WHERE task_id=$1", id).Scan(&count); err != nil {
			t.Fatal(err)
		}
		return count
	}
	before := events()
	prefix := strings.ReplaceAll("Task "+id+" ", "'", "''")
	match := "starts_with(intent, '" + prefix + "')"
	if session != "" {
		match += " AND resource = 'inbox/" + strings.ReplaceAll(session, "'", "''") + "'"
	}
	if _, err := e.st.Pool.Exec(t.Context(), "ALTER TABLE coordination_intents ADD CONSTRAINT test_task_inbox_failure CHECK (NOT ("+match+")) NOT VALID"); err != nil {
		t.Fatal(err)
	}
	drop := sync.OnceFunc(func() {
		if _, err := e.st.Pool.Exec(context.Background(), "ALTER TABLE coordination_intents DROP CONSTRAINT IF EXISTS test_task_inbox_failure"); err != nil {
			t.Error(err)
		}
	})
	t.Cleanup(drop)
	return func() {
		drop()
		if after := events(); after != before {
			t.Fatalf("task events after rollback: %d, want %d", after, before)
		}
	}
}

// #492: the agent that hands out a task hears when it is done, and can send
// work back with changes; the worker hears the review. Approval stays a person's.
func TestTaskHandoffLoopBetweenAgents(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	const lead, worker = "claude-code:lead", "codex:worker"

	// Done: the creator is told, with the PR.
	status, b := taskCall(e, owner.key, lead, "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "Fix the inbox", "brief": "b", "assignee": worker})
	e.must(201, status, b, "create task")
	var done taskView
	_ = json.Unmarshal(b, &done)
	restore := failTaskInbox(t, e, done.ID)
	status, b = taskCall(e, owner.key, worker, "POST", "/coordination/tasks/"+done.ID+"/finish", map[string]any{"state": "completed", "note": "must roll back"})
	e.must(500, status, b, "finish must fail with its inbox write")
	restore()
	status, b = taskCall(e, owner.key, worker, "POST", "/coordination/tasks/"+done.ID+"/finish", map[string]any{"state": "completed", "pr_url": "https://github.com/memrohq/memro/pull/9", "note": "tests pass"})
	e.must(200, status, b, "finish")
	// Simulate losing the successful response and repeating finish with a different note.
	status, b = taskCall(e, owner.key, worker, "POST", "/coordination/tasks/"+done.ID+"/finish", map[string]any{"state": "completed", "note": "retry"})
	e.must(200, status, b, "idempotent finish")
	if got := inbox(t, e, owner.key, lead); strings.Count(got, done.ID) != 1 || !strings.Contains(got, "is done: https://github.com/memrohq/memro/pull/9. tests pass.") {
		t.Fatalf("creator inbox after finish = %q", got)
	}
	if got := inbox(t, e, owner.key, worker); got != "" {
		t.Fatalf("the finishing agent is not told about its own finish: %q", got)
	}

	// Review "agent": ready for review reaches the creator.
	status, b = taskCall(e, owner.key, lead, "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "Rank recall", "brief": "b", "machine": "host-a", "assignee": "any:codex", "review": "agent", "allow_duplicate": true})
	e.must(201, status, b, "create review task")
	var task taskView
	_ = json.Unmarshal(b, &task)
	registerTaskWorker(e, owner.key, "host-a", "handoff-host", 2)
	status, b = taskCall(e, owner.key, worker, "POST", "/coordination/tasks/"+task.ID+"/claim", map[string]any{"machine": "host-a", "session": worker, "idempotency_key": "handoff-1"})
	e.must(200, status, b, "claim")
	_ = json.Unmarshal(b, &task)
	attempt := task.Attempt.AttemptID
	status, b = taskCall(e, owner.key, worker, "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "running", "attempt_id": attempt})
	e.must(200, status, b, "start")
	const pickup = "is being revised. The worker picked up the requested changes"
	if strings.Contains(inbox(t, e, owner.key, lead), pickup) {
		t.Fatal("an initial start is not a correction pickup")
	}
	restore = failTaskInbox(t, e, task.ID)
	status, b = taskCall(e, owner.key, worker, "POST", "/coordination/tasks/"+task.ID+"/question", map[string]any{"attempt_id": attempt, "kind": "question", "text": "Which repo?"})
	e.must(500, status, b, "question must fail with its inbox write")
	restore()
	verification := map[string]any{"commit": "abc123", "base": "base123", "is_descendant": true, "diff_files": []string{"a.go"}, "tests": map[string]any{"command": "go test ./...", "status": "passed", "exit_code": 0, "summary": "passed"}, "verified_by": "memrod@host-a", "at": "2026-12-22T04:22:00Z"}
	result := map[string]any{"branch": "codex/rank", "commit": "abc123", "pr_url": nil, "tests": map[string]any{"command": "go test ./...", "status": "passed", "summary": "passed"}, "summary": "done", "verification": verification}
	restore = failTaskInbox(t, e, task.ID)
	status, b = taskCall(e, owner.key, worker, "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "review_required", "attempt_id": attempt, "result": result})
	e.must(500, status, b, "submission must fail with its inbox write")
	restore()
	status, b = taskCall(e, owner.key, worker, "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "review_required", "attempt_id": attempt, "result": result})
	e.must(200, status, b, "ready for review")
	if got := inbox(t, e, owner.key, lead); !strings.Contains(got, task.ID+" (Rank recall) is ready for review") {
		t.Fatalf("creator inbox after review_required = %q", got)
	}

	// Reading the notification must not erase the creator's pending review.
	recoverReviews := func(session, assignee string, want bool) {
		t.Helper()
		status, body := taskCall(e, owner.key, session, "GET", "/coordination/tasks?assignee="+assignee+"&include_pending_reviews=1", nil)
		e.must(200, status, body, "recover reviews")
		var page struct {
			Pending []struct{ ID, Repo, Worker, Commit string } `json:"pending_reviews"`
		}
		if err := json.Unmarshal(body, &page); err != nil {
			t.Fatal(err)
		}
		if !want {
			if len(page.Pending) != 0 {
				t.Fatalf("unexpected reviews: %+v", page.Pending)
			}
			return
		}
		if len(page.Pending) != 1 || page.Pending[0].ID != task.ID || page.Pending[0].Repo != "memro" || page.Pending[0].Worker != worker || page.Pending[0].Commit != "abc123" {
			t.Fatalf("missing review after notification: %s", body)
		}
	}
	recoverReviews(lead, lead, true)
	recoverReviews(worker, lead, false)
	recoverReviews("codex:other", "codex:other", false)

	review := func(session, decision string) (int, []byte) {
		return taskCall(e, owner.key, session, "POST", "/coordination/tasks/"+task.ID+"/review", map[string]any{"decision": decision, "attempt_id": attempt, "note": "rank by repo first"})
	}
	status, b = review(worker, "changes")
	e.must(403, status, b, "the worker cannot review its own work")
	status, b = review("codex:bystander", "changes")
	e.must(403, status, b, "another agent cannot review")
	status, b = review(lead, "approve")
	e.must(403, status, b, "an agent cannot approve")
	restore = failTaskInbox(t, e, task.ID)
	status, b = review(lead, "changes")
	e.must(500, status, b, "a lost correction cannot move work out of review")
	restore()
	recoverReviews(lead, lead, true)
	status, b = review(lead, "changes")
	e.must(200, status, b, "the creating agent sends it back")
	recoverReviews(lead, lead, false)
	if got := inbox(t, e, owner.key, worker); !strings.Contains(got, task.ID+" (Rank recall) needs changes: rank by repo first.") {
		t.Fatalf("worker inbox after changes = %q", got)
	}

	// A correction is a second review round, even if both arrive within one second.
	path := "/coordination/tasks/" + task.ID
	resume := func(id string) (int, []byte) {
		return taskCall(e, owner.key, worker, "POST", path+"/transition", map[string]any{"to": "running", "attempt_id": id})
	}
	status, b = resume("att_stale")
	e.must(409, status, b, "stale worker cannot acknowledge a correction")
	restore = failTaskInbox(t, e, task.ID)
	status, b = resume(attempt)
	e.must(500, status, b, "resume rolls back if pickup cannot be delivered")
	restore()
	status, b = resume(attempt)
	e.must(200, status, b, "resume correction")
	status, b = resume(attempt)
	e.must(409, status, b, "a repeated resume cannot acknowledge twice")
	if got := inbox(t, e, owner.key, lead); strings.Count(got, task.ID+" (Rank recall) "+pickup) != 1 || strings.Contains(got, "was approved") {
		t.Errorf("expected one correction pickup and no approval: %q", got)
	}
	if got := inbox(t, e, owner.key, worker); strings.Contains(got, pickup) {
		t.Errorf("worker received their own pickup: %q", got)
	}
	result["commit"] = "def456"
	verification["commit"] = "def456"
	result["summary"] = "ranked by repo first"
	status, b = taskCall(e, owner.key, worker, "POST", path+"/transition", map[string]any{"to": "review_required", "attempt_id": attempt, "result": result})
	e.must(200, status, b, "submit correction")
	notices := inbox(t, e, owner.key, lead)
	if strings.Count(notices, task.ID+" (Rank recall) is ready for review") != 2 {
		t.Errorf("missing second review: %q", notices)
	}
	if strings.Contains(notices, "task approve") {
		t.Errorf("instructed the agent to approve: %q", notices)
	}
	status, b = review(lead, "approve")
	e.must(403, status, b, "creator still cannot approve correction")
	approve := func() (int, []byte) {
		return humanTaskCall(e, owner.session, team, "POST", path+"/review", map[string]any{"attempt_id": attempt, "decision": "approve", "note": "verified correction"})
	}
	// Either write must fail the approval. If the creator's write fails
	// second, the worker's first notice must roll back too.
	for _, recipient := range []string{worker, lead} {
		restore = failTaskInboxFor(t, e, task.ID, recipient)
		status, b = approve()
		e.must(500, status, b, "approval must fail with its inbox write")
		restore()
		if got := inbox(t, e, owner.key, worker); strings.Contains(got, "was approved") {
			t.Fatalf("worker saw a rolled-back approval: %q", got)
		}
	}
	status, b = approve()
	e.must(200, status, b, "person approves correction")
	if got := inbox(t, e, owner.key, worker); strings.Count(got, task.ID+" (Rank recall) was approved: verified correction.") != 1 {
		t.Fatalf("missing verdict: %q", got)
	}
	if got := inbox(t, e, owner.key, lead); strings.Count(got, task.ID+" (Rank recall) was approved by a person") != 1 || strings.Contains(got, "verified correction") {
		t.Errorf("creator should get the outcome once without the reviewer's note: %q", got)
	}
	if got := inbox(t, e, owner.key, "codex:other"); strings.Contains(got, task.ID) {
		t.Errorf("a bystander received a handoff notice: %q", got)
	}
	var approved string
	if err := e.st.Pool.QueryRow(t.Context(), "SELECT approved_commit FROM coordination_task_attempts WHERE id=$1", attempt).Scan(&approved); err != nil || approved != "def456" {
		t.Fatalf("approved %q: %v", approved, err)
	}
}

func TestFinishNoticeUTF8Boundary(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	const lead, worker = "claude-code:lead", "codex:worker"
	for _, tc := range []struct{ title, want string }{
		{strings.Repeat("a", 119) + "é", strings.Repeat("a", 119) + "é"},
		{strings.Repeat("界", 121), strings.Repeat("界", 120) + "…"},
	} {
		status, b := taskCall(e, owner.key, lead, "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": tc.title, "brief": "b", "assignee": worker, "allow_duplicate": true})
		e.must(201, status, b, "create task with multibyte title")
		var task taskView
		if err := json.Unmarshal(b, &task); err != nil {
			t.Fatal(err)
		}
		status, b = taskCall(e, owner.key, worker, "POST", "/coordination/tasks/"+task.ID+"/finish", map[string]any{"state": "completed", "note": "ok"})
		e.must(200, status, b, "finish with valid UTF-8 notice")
		if got := inbox(t, e, owner.key, lead); !strings.Contains(got, task.ID+" ("+tc.want+") is done. ok.") {
			t.Fatalf("wrong title in notice: %q", got)
		}
	}
}
