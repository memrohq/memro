// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/api"
)

type taskBundleFixture struct{}

func (taskBundleFixture) Bundle(_ context.Context, _, _ string, base, commit string) (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader("bundle:" + base + ":" + commit)), nil
}

type taskView struct {
	ID       string `json:"id"`
	State    string `json:"state"`
	Base     string `json:"base"`
	Assignee string `json:"assignee"`
	Attempt  *struct {
		AttemptID string `json:"attempt_id"`
	} `json:"attempt"`
	Question *struct {
		AskedBy struct {
			Kind      string  `json:"kind"`
			Session   *string `json:"session"`
			AttemptID *string `json:"attempt_id"`
		} `json:"asked_by"`
		Answer     *string `json:"answer"`
		AnsweredBy *struct {
			Kind   string  `json:"kind"`
			UserID *string `json:"user_id"`
		} `json:"answered_by"`
	} `json:"question"`
}

func taskCall(e *env, key, session, method, path string, body any) (int, []byte) {
	return e.do(nil, "", method, path, j(body), map[string]string{"Authorization": "Bearer " + key, "X-Session-Id": session})
}
func humanTaskCall(e *env, session string, team uuid.UUID, method, path string, body any) (int, []byte) {
	return e.do(nil, "", method, path, j(body), map[string]string{"Authorization": "Bearer " + session, "X-Team-Id": team.String()})
}
func registerTaskWorker(e *env, key, machine, id string, slots int) []byte {
	status, b := taskCall(e, key, "codex:runner", "POST", "/coordination/workers", map[string]any{"worker_id": id, "machine": machine, "tools": []any{map[string]any{"kind": "codex", "model": "test", "can_commit": true, "sandbox": "gvisor"}}, "repos": []string{"memro"}, "slots_free": slots})
	e.must(200, status, b, "register task worker")
	return b
}

func TestTaskAssignmentCanChangeBeforeClaimAndIsAudited(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	status, body := taskCall(e, owner.key, "codex:creator", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "unassigned task", "brief": "assign before dispatch",
	})
	e.must(201, status, body, "create unassigned task")
	var task taskView
	if err := json.Unmarshal(body, &task); err != nil {
		t.Fatal(err)
	}
	if task.Assignee != "" {
		t.Fatalf("new task assignee = %q, want unassigned", task.Assignee)
	}
	status, body = taskCall(e, owner.key, "codex:creator", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "queued child", "brief": "assign while queued", "after": []string{task.ID},
	})
	e.must(201, status, body, "create queued task")
	var queued taskView
	if err := json.Unmarshal(body, &queued); err != nil {
		t.Fatal(err)
	}
	status, body = taskCall(e, owner.key, "codex:creator", "PUT", "/coordination/tasks/"+queued.ID, map[string]any{
		"assignee": "codex:queued", "machine": "host-a",
	})
	e.must(200, status, body, "assign queued task")
	if err := json.Unmarshal(body, &queued); err != nil {
		t.Fatal(err)
	}
	if queued.State != "queued" || queued.Assignee != "codex:queued" {
		t.Fatalf("queued assignment = %+v", queued)
	}
	registerTaskWorker(e, owner.key, "host-a", "worker-host-a", 1)
	status, body = taskCall(e, owner.key, "codex:runner", "POST", "/coordination/tasks/"+task.ID+"/claim", map[string]any{
		"machine": "host-a", "session": "codex:runner", "idempotency_key": "unassigned-claim",
	})
	e.must(409, status, body, "unassigned task cannot be claimed")

	status, body = taskCall(e, owner.key, "codex:creator", "PUT", "/coordination/tasks/"+task.ID, map[string]any{
		"assignee": "codex:runner", "machine": "host-a",
	})
	e.must(200, status, body, "assign ready task")
	staleStatus, staleBody := taskCall(e, owner.key, "codex:old", "PUT", "/coordination/tasks/"+task.ID, map[string]any{
		"expected_assignee": "codex:old", "assignee": "any:codex",
	})
	e.must(409, staleStatus, staleBody, "a stale rollback cannot overwrite the new assignment")
	status, body = taskCall(e, owner.key, "codex:creator", "GET", "/coordination/tasks/"+task.ID, nil)
	e.must(200, status, body, "read assignment after stale rollback")
	var assigned taskView
	if err := json.Unmarshal(body, &assigned); err != nil {
		t.Fatal(err)
	}
	if assigned.Assignee != "codex:runner" {
		t.Fatalf("assigned task = %+v", assigned)
	}
	status, body = taskCall(e, owner.key, "codex:runner", "POST", "/coordination/tasks/"+task.ID+"/claim", map[string]any{
		"machine": "host-a", "session": "codex:runner", "idempotency_key": "assigned-claim",
	})
	e.must(200, status, body, "claim assigned task")
	var claimed taskView
	if err := json.Unmarshal(body, &claimed); err != nil {
		t.Fatal(err)
	}
	status, body = taskCall(e, owner.key, "codex:runner", "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{
		"to": "running", "attempt_id": claimed.Attempt.AttemptID,
	})
	e.must(200, status, body, "start assigned task")
	_, outsider := e.newTeam()
	for _, check := range []struct {
		key, query string
		want       bool
	}{
		{owner.key, "&include_running_titles=1", true},
		{owner.key, "", false},
		{outsider.key, "&include_running_titles=1", false},
	} {
		code, data := taskCall(e, check.key, "codex:reader", "GET", "/coordination/tasks?state=ready"+check.query, nil)
		e.must(200, code, data, "ready tasks with optional active titles")
		var page struct {
			Titles []struct{ Session, Repo, Title string } `json:"running_titles"`
		}
		if err := json.Unmarshal(data, &page); err != nil {
			t.Fatal(err)
		}
		if (len(page.Titles) > 0) != check.want || strings.Contains(string(data), "assign before dispatch") {
			t.Fatalf("unexpected title or leaked brief: %s", data)
		}
		if check.want && (page.Titles[0].Session != "codex:runner" || page.Titles[0].Repo != "memro" || page.Titles[0].Title != "unassigned task") {
			t.Fatalf("wrong active task: %s", data)
		}
	}
	status, body = taskCall(e, owner.key, "codex:creator", "PUT", "/coordination/tasks/"+task.ID, map[string]any{
		"assignee": "codex:other",
	})
	e.must(409, status, body, "refuse running task reassignment")

	status, body = taskCall(e, owner.key, "codex:creator", "GET", "/coordination/tasks/"+task.ID+"/events", nil)
	e.must(200, status, body, "read assignment audit")
	var events struct {
		Events []struct {
			Type string `json:"type"`
			To   string `json:"to"`
			Note string `json:"note"`
		} `json:"events"`
	}
	if err := json.Unmarshal(body, &events); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, event := range events.Events {
		if event.Type == "assigned" && event.To == "codex:runner" && strings.Contains(event.Note, "host-a") {
			found = true
		}
	}
	if !found {
		t.Fatalf("assignment event missing from task history: %s", body)
	}
}

func TestTaskDispatchLifecycleOrderingQuestionsReviewAndAudit(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	status, b := taskCall(e, owner.key, "codex:creator", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "first", "brief": "do first", "base": "main", "machine": "host-a", "assignee": "any:codex", "review": "human", "retry_policy": map[string]any{"max_attempts": 2, "on": []string{}}})
	e.must(201, status, b, "create parent")
	var parent taskView
	if err := json.Unmarshal(b, &parent); err != nil {
		t.Fatal(err)
	}
	if len(parent.ID) < 8 || parent.State != "ready" {
		t.Fatalf("created task = %+v", parent)
	}
	status, b = taskCall(e, owner.key, "codex:creator", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "second", "brief": "wait for first", "after": []string{parent.ID}, "assignee": "any:codex"})
	e.must(201, status, b, "create dependent")
	var child taskView
	if err := json.Unmarshal(b, &child); err != nil {
		t.Fatal(err)
	}
	if child.State != "queued" {
		t.Fatalf("dependent state %s, want queued", child.State)
	}
	registerTaskWorker(e, owner.key, "host-a", "worker-host-a", 2)
	claimBody := map[string]any{"machine": "host-a", "session": "codex:worker", "idempotency_key": "claim-first"}
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+parent.ID+"/claim", claimBody)
	e.must(200, status, b, "claim parent")
	var claimed taskView
	if err := json.Unmarshal(b, &claimed); err != nil {
		t.Fatal(err)
	}
	if claimed.State != "claimed" || claimed.Attempt == nil {
		t.Fatalf("claim result = %+v", claimed)
	}
	attemptID := claimed.Attempt.AttemptID
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+parent.ID+"/claim", claimBody)
	e.must(200, status, b, "idempotent repeat claim")
	var again taskView
	if err := json.Unmarshal(b, &again); err != nil {
		t.Fatal(err)
	}
	if again.Attempt == nil || again.Attempt.AttemptID != attemptID {
		t.Fatalf("claim retry changed attempt: %+v", again)
	}
	workerTransition := func(to string, result any, want int) {
		payload := map[string]any{"to": to, "attempt_id": attemptID, "note": "worker update"}
		if result != nil {
			if to == "review_required" {
				result.(map[string]any)["verification"] = map[string]any{"commit": "abc123", "base": "base123", "is_descendant": true, "diff_files": []string{"server/tasks.go"}, "tests": map[string]any{"command": "go test ./...", "status": "passed", "exit_code": 0, "summary": "passed"}, "verified_by": "memrod@host-a", "at": "2026-12-22T04:22:00Z"}
			}
			payload["result"] = result
		}
		code, body := taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+parent.ID+"/transition", payload)
		e.must(want, code, body, "worker transition "+to)
	}
	workerTransition("running", nil, 200)
	verificationFailurePayload := map[string]any{"to": "running", "attempt_id": attemptID, "note": map[string]any{"kind": "verification_failed", "reason": "tests_failed", "summary": "dispatcher found 2 failures"}, "result": map[string]any{"branch": "codex/x", "commit": "abc123", "pr_url": nil, "tests": map[string]any{"command": "npm test", "status": "passed", "summary": "agent says passed"}, "verification": map[string]any{"commit": "abc123", "base": "base123", "is_descendant": true, "diff_files": []string{"server/tasks.go"}, "tests": map[string]any{"command": "npm test", "status": "failed", "exit_code": 1, "summary": "dispatcher found 2 failures"}, "verified_by": "memrod@host-a", "at": "2026-12-22T04:21:00Z"}, "summary": "work complete"}}
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+parent.ID+"/transition", verificationFailurePayload)
	e.must(200, status, b, "failed verification stays running")
	workerFailureBody := b
	status, b = taskCall(e, owner.key, "codex:intruder", "POST", "/coordination/tasks/"+parent.ID+"/transition", verificationFailurePayload)
	e.must(409, status, b, "verification failure from a non-owner is fenced")
	staleVerification := map[string]any{}
	for k, v := range verificationFailurePayload {
		staleVerification[k] = v
	}
	staleVerification["attempt_id"] = "att_stale"
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+parent.ID+"/transition", staleVerification)
	e.must(409, status, b, "verification failure from a stale attempt is fenced")
	var verificationFailure taskView
	if err := json.Unmarshal(workerFailureBody, &verificationFailure); err != nil {
		t.Fatal(err)
	}
	if verificationFailure.State != "running" {
		t.Fatalf("failed verification state=%s", verificationFailure.State)
	}
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+parent.ID+"/question", map[string]any{"attempt_id": attemptID, "text": "Run migrations on staging?", "kind": "approval"})
	e.must(200, status, b, "ask approval")
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+parent.ID+"/answer", map[string]any{"answer": "yes", "attempt_id": attemptID})
	e.must(403, status, b, "agent key cannot answer")
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+parent.ID+"/answer", map[string]any{"answer": "yes"})
	e.must(400, status, b, "answer requires an attempt")
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+parent.ID+"/answer", map[string]any{"answer": "yes", "attempt_id": "att_stale"})
	e.must(409, status, b, "stale answer")
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+parent.ID+"/answer", map[string]any{"answer": "yes", "attempt_id": attemptID})
	e.must(200, status, b, "human answers")
	var answered taskView
	if err := json.Unmarshal(b, &answered); err != nil {
		t.Fatal(err)
	}
	if answered.State != "running" || answered.Question == nil || answered.Question.AnsweredBy == nil || answered.Question.AnsweredBy.Kind != "human" || answered.Question.AnsweredBy.UserID == nil || *answered.Question.AnsweredBy.UserID != owner.user.String() {
		t.Fatalf("answer audit = %+v", answered)
	}
	workerTransition("review_required", map[string]any{"branch": "codex/x", "commit": "abc123", "pr_url": nil, "tests": map[string]any{"command": "go test ./...", "status": "passed", "summary": "292 passed"}, "summary": "work complete"}, 200)
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+parent.ID+"/review", map[string]any{"attempt_id": attemptID, "decision": "approve"})
	e.must(403, status, b, "agent key cannot approve")
	for _, decision := range []string{"changes", "approve"} {
		status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+parent.ID+"/review", map[string]any{"decision": decision})
		e.must(400, status, b, decision+" requires an attempt")
		status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+parent.ID+"/review", map[string]any{"decision": decision, "attempt_id": "att_stale"})
		e.must(409, status, b, "stale "+decision)
		var stale map[string]any
		if err := json.Unmarshal(b, &stale); err != nil || stale["error"] != "stale_attempt" || stale["current_attempt_id"] != attemptID {
			t.Fatalf("stale review response: %s", b)
		}
	}
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+parent.ID+"/review", map[string]any{"attempt_id": attemptID, "decision": "changes", "note": "fix one item"})
	e.must(200, status, b, "request changes")
	workerTransition("running", nil, 200)
	workerTransition("review_required", map[string]any{"branch": "codex/x", "commit": "abc123", "pr_url": nil, "tests": map[string]any{"command": "go test ./...", "status": "passed", "summary": "292 passed"}, "summary": "updated work"}, 200)
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+parent.ID+"/review", map[string]any{"attempt_id": attemptID, "decision": "approve", "note": "approved"})
	e.must(200, status, b, "approve")
	var currentAttempt string
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT current_attempt_id FROM coordination_tasks WHERE id=$1`, parent.ID).Scan(&currentAttempt); err != nil {
		t.Fatal(err)
	}
	if currentAttempt != attemptID {
		t.Fatalf("approval changed current attempt from %s to %s", attemptID, currentAttempt)
	}
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+parent.ID+"/land", map[string]any{"attempt_id": attemptID})
	e.must(200, status, b, "start landing")
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+parent.ID+"/transition", map[string]any{"to": "completed", "main_commit": "bypass"})
	e.must(400, status, b, "reviewer cannot bypass the landing attempt")
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+parent.ID+"/transition", map[string]any{"to": "completed", "attempt_id": attemptID, "main_commit": "fedcba98"})
	e.must(200, status, b, "complete landing")
	status, b = taskCall(e, owner.key, "codex:creator", "GET", "/coordination/tasks/"+child.ID, nil)
	e.must(200, status, b, "read dependent")
	var ready taskView
	if err := json.Unmarshal(b, &ready); err != nil {
		t.Fatal(err)
	}
	if ready.State != "ready" || ready.Base != "fedcba98" {
		t.Fatalf("dependent = %+v", ready)
	}
	status, b = taskCall(e, owner.key, "codex:creator", "GET", "/coordination/tasks/"+parent.ID+"/events", nil)
	e.must(200, status, b, "read unified event stream")
	var stream struct {
		Events []map[string]any `json:"events"`
		Next   any              `json:"next"`
	}
	if err := json.Unmarshal(b, &stream); err != nil {
		t.Fatal(err)
	}
	if len(stream.Events) < 10 || stream.Next != nil {
		t.Fatalf("task events incomplete: %d", len(stream.Events))
	}
	landStarted := false
	for _, event := range stream.Events {
		if event["type"] == "land_started" && event["attempt_id"] == attemptID {
			landStarted = true
			break
		}
	}
	if !landStarted {
		t.Fatalf("task events missing land_started for attempt %s", attemptID)
	}
}

func TestTaskConcurrentClaimsOneWinner(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	status, b := taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "race", "brief": "one winner", "machine": "host-a", "assignee": "any:codex"})
	e.must(201, status, b, "create")
	var task taskView
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	registerTaskWorker(e, owner.key, "host-a", "race-host", 2)
	var wg sync.WaitGroup
	codes := make(chan int, 2)
	for _, session := range []string{"codex:one", "codex:two"} {
		wg.Add(1)
		go func(session string) {
			defer wg.Done()
			code, _ := taskCall(e, owner.key, session, "POST", "/coordination/tasks/"+task.ID+"/claim", map[string]any{"machine": "host-a", "session": session, "idempotency_key": session})
			codes <- code
		}(session)
	}
	wg.Wait()
	close(codes)
	success, conflict := 0, 0
	for code := range codes {
		if code == 200 {
			success++
		} else if code == 409 {
			conflict++
		}
	}
	if success != 1 || conflict != 1 {
		t.Fatalf("claim race: success=%d conflict=%d", success, conflict)
	}
}

func TestTaskRecoveryHumanBoundaryFencingAndRetry(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	status, b := taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "recover", "brief": "recover lease", "machine": "host-a", "assignee": "any:codex", "retry_policy": map[string]any{"max_attempts": 2, "on": []string{}}})
	e.must(201, status, b, "create")
	var task taskView
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	registerTaskWorker(e, owner.key, "host-a", "recovery-host", 2)
	claim := func(session, key string) (int, []byte) {
		return taskCall(e, owner.key, session, "POST", "/coordination/tasks/"+task.ID+"/claim", map[string]any{"machine": "host-a", "session": session, "idempotency_key": key})
	}
	status, b = claim("codex:worker", "first")
	e.must(200, status, b, "claim")
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	oldAttempt := task.Attempt.AttemptID
	if _, err := e.st.Pool.Exec(context.Background(), `UPDATE coordination_task_attempts SET lease_expires_at=NOW()-INTERVAL '1 second' WHERE id=$1`, oldAttempt); err != nil {
		t.Fatal(err)
	}
	status, b = claim("codex:worker", "first")
	e.must(409, status, b, "expired key cannot replay before the next task read")
	status, b = taskCall(e, owner.key, "codex:worker", "GET", "/coordination/tasks/"+task.ID, nil)
	e.must(200, status, b, "expiry puts task in attention")
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	if task.State != "needs_attention" {
		t.Fatalf("state after expiry %q", task.State)
	}
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/recover", map[string]any{"action": "resume", "attempt_id": oldAttempt})
	e.must(403, status, b, "agent key cannot recover")
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+task.ID+"/recover", map[string]any{"action": "resume"})
	e.must(400, status, b, "recovery requires an attempt")
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+task.ID+"/recover", map[string]any{"action": "retry", "attempt_id": "att_stale", "note": "stale view"})
	e.must(409, status, b, "stale human recovery")
	var stale map[string]any
	if err := json.Unmarshal(b, &stale); err != nil {
		t.Fatal(err)
	}
	if stale["error"] != "stale_attempt" || stale["current_attempt_id"] != oldAttempt {
		t.Fatalf("stale response %v", stale)
	}
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+task.ID+"/recover", map[string]any{"action": "resume", "attempt_id": oldAttempt, "note": "same worker resumed"})
	e.must(200, status, b, "resume same attempt")
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	if task.State != "running" || task.Attempt == nil || task.Attempt.AttemptID != oldAttempt {
		t.Fatalf("resume result %+v", task)
	}
	if _, err := e.st.Pool.Exec(context.Background(), `UPDATE coordination_task_attempts SET lease_expires_at=NOW()-INTERVAL '1 second' WHERE id=$1`, oldAttempt); err != nil {
		t.Fatal(err)
	}
	status, b = taskCall(e, owner.key, "codex:worker", "GET", "/coordination/tasks/"+task.ID, nil)
	e.must(200, status, b, "lease expires after resume")
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+task.ID+"/recover", map[string]any{"action": "retry", "attempt_id": oldAttempt, "note": "retry after reboot"})
	e.must(200, status, b, "retry task")
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	if task.State != "ready" || task.Attempt != nil || task.Assignee != "any:codex" {
		t.Fatalf("retry result %+v", task)
	}
	status, b = claim("codex:worker", "first")
	e.must(409, status, b, "superseded key cannot claim a ready task")
	status, b = claim("codex:worker2", "second")
	e.must(200, status, b, "claim retry attempt")
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	if task.Attempt == nil || task.Attempt.AttemptID == "" || task.Attempt.AttemptID == oldAttempt {
		t.Fatalf("retry did not create a new attempt: %+v", task.Attempt)
	}
	status, b = claim("codex:worker", "first")
	e.must(409, status, b, "superseded key cannot return the replacement attempt")
	status, b = claim("codex:worker2", "second")
	e.must(200, status, b, "replay live retry attempt")
	var replay taskView
	if err := json.Unmarshal(b, &replay); err != nil {
		t.Fatal(err)
	}
	if replay.Attempt == nil || replay.Attempt.AttemptID != task.Attempt.AttemptID {
		t.Fatalf("live replay changed the attempt: %+v", replay.Attempt)
	}
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "running", "attempt_id": oldAttempt})
	e.must(409, status, b, "old attempt is fenced")
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+task.ID+"/recover", map[string]any{"action": "cancel", "attempt_id": task.Attempt.AttemptID, "note": "stop"})
	e.must(409, status, b, "cancel only from needs_attention or other allowed state")
}

func TestTaskClaimIsOnlyReadyTransition(t *testing.T) {
	e := setup(t, func(d *api.Deps) { d.TaskBundles = taskBundleFixture{} })
	team, owner := e.newTeam()
	status, b := taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "personal", "brief": "approval boundary", "review": "none", "assignee": "any:codex"})
	e.must(201, status, b, "review none task")
	var task taskView
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	registerTaskWorker(e, owner.key, "local", "local-host", 1)
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "claimed"})
	e.must(409, status, b, "claim is the only ready transition")
	status, b = taskCall(e, owner.key, "codex:auto", "POST", "/coordination/tasks/"+task.ID+"/claim", map[string]any{"machine": "local", "session": "codex:auto", "idempotency_key": "auto-1"})
	e.must(200, status, b, "claim review none task")
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	attempt := task.Attempt.AttemptID
	status, b = taskCall(e, owner.key, "codex:auto", "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "running", "attempt_id": attempt})
	e.must(200, status, b, "start review none task")
	status, b = taskCall(e, owner.key, "codex:auto", "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "review_required", "attempt_id": attempt, "result": map[string]any{"branch": "codex/none", "commit": "cafe123", "pr_url": nil, "tests": map[string]any{"command": "go test ./...", "status": "passed", "summary": "passed"}, "verification": map[string]any{"commit": "cafe123", "base": "base123", "is_descendant": true, "diff_files": []string{"server/tasks.go"}, "tests": map[string]any{"command": "go test ./...", "status": "passed", "exit_code": 0, "summary": "passed"}, "verified_by": "memrod@local", "at": "2026-12-22T04:22:00Z"}, "summary": "complete"}})
	e.must(200, status, b, "complete review none task")
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	if task.State != "review_required" {
		t.Fatalf("worker verification moved review=none task to %q, want review_required", task.State)
	}
	var reviewed struct {
		Result struct {
			Verification struct {
				SelfReported bool `json:"self_reported"`
			} `json:"verification"`
		} `json:"result"`
	}
	if err := json.Unmarshal(b, &reviewed); err != nil || !reviewed.Result.Verification.SelfReported {
		t.Fatalf("worker verification was not labelled self-reported: %s (err %v)", b, err)
	}
	var approvedCommit *string
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT approved_commit FROM coordination_task_attempts WHERE id=$1`, attempt).Scan(&approvedCommit); err != nil || approvedCommit != nil {
		t.Fatalf("self-reported verification set approved_commit=%v, err=%v", approvedCommit, err)
	}
	status, b = taskCall(e, owner.key, "codex:auto", "POST", "/coordination/tasks/"+task.ID+"/land", map[string]any{"attempt_id": attempt})
	e.must(403, status, b, "self-reported verification cannot authorize landing")
	status, b = taskCall(e, owner.key, "codex:auto", "GET", "/coordination/tasks/"+task.ID+"/attempts/"+attempt+"/bundle", nil)
	e.must(403, status, b, "self-reported verification cannot authorize export")
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+task.ID+"/review", map[string]any{"decision": "approve", "attempt_id": attempt})
	e.must(200, status, b, "person approval authorizes the reported result")
	status, b = taskCall(e, owner.key, "codex:auto", "POST", "/coordination/tasks/"+task.ID+"/land", map[string]any{"attempt_id": attempt})
	e.must(200, status, b, "person-approved result can land")
	status, b = taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "cancel dependency", "brief": "block dependent on cancel", "assignee": "any:codex"})
	e.must(201, status, b, "create cancel dependency")
	var cancelledParent taskView
	if err := json.Unmarshal(b, &cancelledParent); err != nil {
		t.Fatal(err)
	}
	status, b = taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "blocked child", "brief": "never ready", "after": []string{cancelledParent.ID}, "assignee": "any:codex"})
	e.must(201, status, b, "create blocked dependent")
	var blockedChild taskView
	if err := json.Unmarshal(b, &blockedChild); err != nil {
		t.Fatal(err)
	}
	status, b = humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+cancelledParent.ID+"/recover", map[string]any{"action": "cancel", "attempt_id": "", "note": "cancel before claim"})
	e.must(200, status, b, "cancel queued task")
	status, b = taskCall(e, owner.key, "codex:create", "GET", "/coordination/tasks/"+blockedChild.ID, nil)
	e.must(200, status, b, "dependent is blocked")
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	if task.State != "blocked" {
		t.Fatalf("cancelled dependent state %q, want blocked", task.State)
	}
}

func TestTaskDependencyCycleAndCapabilityRegistry(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	status, b := taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "cycle A", "brief": "A", "assignee": "any:codex", "requires": map[string]any{"tool": "codex", "repos": []string{"memro"}, "can_commit": true}})
	e.must(201, status, b, "create A")
	var a taskView
	if err := json.Unmarshal(b, &a); err != nil {
		t.Fatal(err)
	}
	status, b = taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "cycle B", "brief": "B", "after": []string{a.ID}, "assignee": "any:codex", "allow_duplicate": true})
	e.must(201, status, b, "create B")
	var child taskView
	if err := json.Unmarshal(b, &child); err != nil {
		t.Fatal(err)
	}
	status, b = taskCall(e, owner.key, "codex:create", "PUT", "/coordination/tasks/"+a.ID, map[string]any{"after": []string{child.ID}, "requires": map[string]any{}})
	e.must(400, status, b, "reject cycle")
	var cycle map[string]any
	if err := json.Unmarshal(b, &cycle); err != nil {
		t.Fatal(err)
	}
	if cycle["error"] != "dependency_cycle" {
		t.Fatalf("cycle response %s", b)
	}
	status, b = taskCall(e, owner.key, "codex:create", "GET", "/coordination/tasks/graph?repo=memro", nil)
	e.must(200, status, b, "read graph")
	var graph struct {
		Nodes []any `json:"nodes"`
		Edges []any `json:"edges"`
	}
	if err := json.Unmarshal(b, &graph); err != nil {
		t.Fatal(err)
	}
	if len(graph.Nodes) != 2 || len(graph.Edges) != 1 {
		t.Fatalf("graph = %s", b)
	}
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+a.ID+"/claim", map[string]any{"machine": "host-cap", "session": "codex:worker", "idempotency_key": "cap-1"})
	if status != 409 {
		t.Fatalf("unregistered claim status=%d body=%s", status, b)
	}
	var notCap map[string]any
	_ = json.Unmarshal(b, &notCap)
	if notCap["error"] != "not_capable" {
		t.Fatalf("not capable response %s", b)
	}
	workerBody := registerTaskWorker(e, owner.key, "host-cap", "cap-runner", 1)
	var worker struct {
		HeartbeatAt    string `json:"heartbeat_at"`
		LeaseExpiresAt string `json:"lease_expires_at"`
	}
	if err := json.Unmarshal(workerBody, &worker); err != nil {
		t.Fatal(err)
	}
	if worker.HeartbeatAt == "" || worker.LeaseExpiresAt == "" {
		t.Fatalf("worker lease fields missing: %s", workerBody)
	}
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+a.ID+"/claim", map[string]any{"machine": "host-cap", "session": "codex:worker", "idempotency_key": "cap-2"})
	e.must(200, status, b, "capable claim")
}

func TestWorkerCannotSelfAssertDispatcherVerification(t *testing.T) {
	e := setup(t, func(d *api.Deps) { d.TaskBundles = taskBundleFixture{} })
	_, owner := e.newTeam()
	status, body := taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "verification boundary check", "brief": "worker verification must be trusted", "review": "none", "assignee": "any:codex",
	})
	e.must(201, status, body, "create task")
	var task taskView
	if err := json.Unmarshal(body, &task); err != nil {
		t.Fatal(err)
	}
	registerTaskWorker(e, owner.key, "verify-host", "verify-host", 1)
	status, body = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/claim", map[string]any{
		"machine": "verify-host", "session": "codex:worker", "idempotency_key": "verify-1",
	})
	e.must(200, status, body, "claim task")
	if err := json.Unmarshal(body, &task); err != nil {
		t.Fatal(err)
	}
	attempt := task.Attempt.AttemptID
	status, body = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "running", "attempt_id": attempt})
	e.must(200, status, body, "start task")
	status, body = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{
		"to": "review_required", "attempt_id": attempt,
		"result": map[string]any{"commit": "fake-commit", "verification": map[string]any{
			"commit": "fake-commit", "base": "base", "is_descendant": true, "diff_files": []string{"src/app.go"},
			"tests":       map[string]any{"command": "go test ./...", "status": "passed", "exit_code": 0},
			"verified_by": "memrod@worker-controlled", "at": "2026-12-25T00:00:00Z",
		}},
	})
	e.must(200, status, body, "worker verification is advisory")
	var returned struct {
		State  string `json:"state"`
		Result struct {
			Verification struct {
				SelfReported bool `json:"self_reported"`
			} `json:"verification"`
		} `json:"result"`
	}
	if err := json.Unmarshal(body, &returned); err != nil {
		t.Fatal(err)
	}
	if returned.State != "review_required" || !returned.Result.Verification.SelfReported {
		t.Fatalf("self-reported verification response = %s", body)
	}
	status, body = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/land", map[string]any{"attempt_id": attempt})
	e.must(403, status, body, "self-reported verification cannot authorize landing")
	status, body = taskCall(e, owner.key, "codex:worker", "GET", "/coordination/tasks/"+task.ID+"/attempts/"+attempt+"/bundle", nil)
	e.must(403, status, body, "self-reported verification cannot authorize export")
}

func verifiedReviewTask(t *testing.T, e *env, key string, reviewer *string) taskView {
	t.Helper()
	status, b := taskCall(e, key, "codex:create", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "bundle", "brief": "export after approval", "machine": "host-a", "assignee": "any:codex", "reviewer": reviewer, "allow_duplicate": true})
	e.must(201, status, b, "create bundle task")
	var task taskView
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	registerTaskWorker(e, key, "host-a", "bundle-host", 2)
	status, b = taskCall(e, key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/claim", map[string]any{"machine": "host-a", "session": "codex:worker", "idempotency_key": "bundle-1"})
	e.must(200, status, b, "claim bundle task")
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	attemptID := task.Attempt.AttemptID
	status, b = taskCall(e, key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "running", "attempt_id": attemptID})
	e.must(200, status, b, "start bundle task")
	verification := map[string]any{"commit": "abc123", "base": "base123", "is_descendant": true, "diff_files": []string{"a.go"}, "tests": map[string]any{"command": "go test ./...", "status": "passed", "exit_code": 0, "summary": "passed"}, "verified_by": "memrod@host-a", "at": "2026-12-22T04:22:00Z"}
	result := map[string]any{"branch": "codex/bundle", "commit": "abc123", "pr_url": nil, "tests": map[string]any{"command": "go test ./...", "status": "passed", "summary": "worker claimed passed"}, "summary": "done", "verification": verification}
	status, b = taskCall(e, key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "review_required", "attempt_id": attemptID, "result": result})
	e.must(200, status, b, "verify bundle task")
	return task
}

func TestTaskBundleExportTokensAndMissingExtension(t *testing.T) {
	e := setup(t, func(d *api.Deps) { d.TaskBundles = taskBundleFixture{} })
	team, owner := e.newTeam()
	task := verifiedReviewTask(t, e, owner.key, nil)
	attemptID := task.Attempt.AttemptID
	status, b := humanTaskCall(e, owner.session, team, "POST", "/coordination/tasks/"+task.ID+"/review", map[string]any{"attempt_id": attemptID, "decision": "approve"})
	e.must(200, status, b, "approve bundle task")
	var currentAttempt string
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT current_attempt_id FROM coordination_tasks WHERE id=$1`, task.ID).Scan(&currentAttempt); err != nil {
		t.Fatal(err)
	}
	if currentAttempt != attemptID {
		t.Fatalf("bundle approval changed current attempt from %s to %s", attemptID, currentAttempt)
	}
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/land", map[string]any{"attempt_id": attemptID})
	e.must(200, status, b, "authorize landing export")
	var grant struct {
		ExportURL string `json:"export_url"`
		Token     string `json:"token"`
		ExpiresAt string `json:"expires_at"`
	}
	if err := json.Unmarshal(b, &grant); err != nil {
		t.Fatal(err)
	}
	if grant.Token == "" || grant.ExpiresAt == "" {
		t.Fatalf("export grant missing fields: %s", b)
	}
	if raw, err := base64.RawURLEncoding.DecodeString(grant.Token); err != nil || len(raw) != 32 {
		t.Fatalf("export token must encode 32 random bytes: len=%d err=%v", len(raw), err)
	}
	status, b = e.do(nil, "", "GET", "/coordination/tasks/"+task.ID+"/attempts/att_stale/bundle", nil, map[string]string{"Authorization": "Bearer " + grant.Token})
	e.must(409, status, b, "reject stale attempt")
	status, b = e.do(nil, "", "GET", grant.ExportURL, nil, map[string]string{"Authorization": "Bearer " + grant.Token})
	e.must(200, status, b, "fetch bundle")
	if string(b) != "bundle:base123:abc123" {
		t.Fatalf("bundle bytes %q", b)
	}
	status, b = e.do(nil, "", "GET", grant.ExportURL, nil, map[string]string{"Authorization": "Bearer " + grant.Token})
	e.must(403, status, b, "reject reused export token")
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/land", map[string]any{"attempt_id": attemptID})
	e.must(200, status, b, "reissue export grant")
	if err := json.Unmarshal(b, &grant); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.Pool.Exec(context.Background(), `UPDATE coordination_task_export_tokens SET expires_at=NOW()-INTERVAL '1 second' WHERE task_id=$1 AND attempt_id=$2`, task.ID, attemptID); err != nil {
		t.Fatal(err)
	}
	status, b = e.do(nil, "", "GET", grant.ExportURL, nil, map[string]string{"Authorization": "Bearer " + grant.Token})
	e.must(403, status, b, "reject expired export token")
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "completed", "attempt_id": attemptID, "main_commit": "main456"})
	e.must(200, status, b, "complete landing with main_commit")
	var landed struct {
		State  string `json:"state"`
		Result struct {
			Commit string `json:"commit"`
		} `json:"result"`
	}
	if err := json.Unmarshal(b, &landed); err != nil {
		t.Fatal(err)
	}
	if landed.State != "completed" || landed.Result.Commit != "main456" {
		t.Fatalf("land result = %s", b)
	}
	status, b = taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "not approved", "brief": "must not export", "machine": "host-a", "assignee": "any:codex"})
	e.must(201, status, b, "create unapproved task")
	var pending taskView
	if err := json.Unmarshal(b, &pending); err != nil {
		t.Fatal(err)
	}
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+pending.ID+"/claim", map[string]any{"machine": "host-a", "session": "codex:worker", "idempotency_key": "bundle-pending"})
	e.must(200, status, b, "claim unapproved task")
	if err := json.Unmarshal(b, &pending); err != nil {
		t.Fatal(err)
	}
	status, b = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+pending.ID+"/land", map[string]any{"attempt_id": pending.Attempt.AttemptID})
	e.must(403, status, b, "reject export before approval")
	status, b = e.do(nil, "", "GET", "/coordination/tasks/"+pending.ID+"/attempts/"+pending.Attempt.AttemptID+"/bundle", nil, map[string]string{"Authorization": "Bearer not-an-export-token"})
	e.must(403, status, b, "reject bundle fetch before approval")
	missing := setup(t)
	status, b = missing.do(nil, "", "GET", "/coordination/tasks/tsk_missing/attempts/att_missing/bundle", nil, map[string]string{"Authorization": "Bearer token"})
	missing.must(501, status, b, "bundle extension missing")
}

func TestTaskReviewOwnerAdminAndConfiguredReviewer(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	admin := e.person("admin", team)
	reviewer := e.person("member", team)

	member := e.person("member", team)
	review := func(session string, task taskView) (int, []byte) {
		return humanTaskCall(e, session, team, "POST", "/coordination/tasks/"+task.ID+"/review", map[string]any{"decision": "approve", "attempt_id": task.Attempt.AttemptID})
	}

	ownerTask := verifiedReviewTask(t, e, owner.key, nil)
	status, body := review(member.session, ownerTask)
	e.must(403, status, body, "unassigned review is not open to other members")
	status, body = review(owner.session, ownerTask)
	e.must(200, status, body, "team owner reviews task without reviewer")
	adminTask := verifiedReviewTask(t, e, owner.key, nil)
	status, body = review(admin.session, adminTask)
	e.must(200, status, body, "team admin reviews task without reviewer")

	personalTask := verifiedReviewTask(t, e, e.personalKey(owner), nil)
	status, body = taskCall(e, owner.session, "", "POST", "/coordination/tasks/"+personalTask.ID+"/review", map[string]any{"decision": "approve", "attempt_id": personalTask.Attempt.AttemptID})
	e.must(200, status, body, "created-by user reviews personal task")

	status, body = taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "bad reviewer", "brief": "untrusted", "reviewer": "human:assigned-reviewer"})
	e.must(400, status, body, "a session label is not a reviewer ID")

	reviewerID := reviewer.user.String()
	assigned := verifiedReviewTask(t, e, owner.key, &reviewerID)
	path := "/coordination/tasks/" + assigned.ID
	attemptID := assigned.Attempt.AttemptID
	approval := map[string]any{"decision": "approve", "attempt_id": attemptID}
	status, body = taskCall(e, reviewer.key, reviewerID, "POST", path+"/review", approval)
	e.must(403, status, body, "agent key cannot review even when it belongs to reviewer")
	status, body = review(owner.session, assigned)
	e.must(403, status, body, "team owner cannot override configured reviewer")
	status, body = review(admin.session, assigned)
	e.must(403, status, body, "team admin cannot override configured reviewer")
	headers := map[string]string{"Authorization": "Bearer " + member.session, "X-Team-Id": team.String(), "X-Session-Id": reviewerID}
	status, body = e.do(nil, "", "POST", path+"/review", j(approval), headers)
	e.must(403, status, body, "a member cannot impersonate the configured reviewer with X-Session-Id")
	status, body = review(reviewer.session, assigned)
	e.must(200, status, body, "configured human reviewer can review without X-Session-Id")
	var approvedBy, commit, actor string
	err := e.st.Pool.QueryRow(context.Background(), `SELECT t.approved_by,a.approved_commit,ev.actor->>'user_id'
		FROM coordination_tasks t JOIN coordination_task_attempts a ON a.id=t.current_attempt_id
		JOIN coordination_task_events ev ON ev.task_id=t.id AND ev.attempt_id=a.id
		WHERE t.id=$1 AND a.id=$2 AND ev.event_type='review_decision' AND ev.to_state='approved'`, assigned.ID, attemptID).Scan(&approvedBy, &commit, &actor)
	if err != nil || approvedBy != reviewerID || actor != reviewerID || commit != "abc123" {
		t.Fatalf("approval binding: approver=%s actor=%s commit=%s err=%v", approvedBy, actor, commit, err)
	}
	land := map[string]any{"attempt_id": attemptID}
	headers["X-Session-Id"] = "codex:worker"
	status, body = e.do(nil, "", "POST", path+"/land", j(land), headers)
	e.must(403, status, body, "a human cannot impersonate the worker")
	status, body = taskCall(e, member.key, "codex:worker", "POST", path+"/land", land)
	e.must(403, status, body, "a different key cannot impersonate the worker")
	status, body = taskCall(e, owner.key, "codex:worker", "POST", path+"/land", land)
	e.must(200, status, body, "the claiming worker can land under the reviewer's approval")
}

func TestTaskApprovalRejectsChangedCommit(t *testing.T) {
	e := setup(t, func(d *api.Deps) { d.TaskBundles = taskBundleFixture{} })
	team, owner := e.newTeam()
	task := verifiedReviewTask(t, e, owner.key, nil)
	path := "/coordination/tasks/" + task.ID
	attemptID := task.Attempt.AttemptID
	status, body := humanTaskCall(e, owner.session, team, "POST", path+"/review", map[string]any{"attempt_id": attemptID, "decision": "approve"})
	e.must(200, status, body, "approve the verified commit")
	setCommits := func(commit, verified string) {
		t.Helper()
		_, err := e.st.Pool.Exec(context.Background(), `UPDATE coordination_tasks SET result =
			jsonb_set(jsonb_set(result,'{commit}',to_jsonb($2::text)),'{verification,commit}',to_jsonb($3::text)) WHERE id=$1`, task.ID, commit, verified)
		if err != nil {
			t.Fatal(err)
		}
	}
	land := func(want int) []byte {
		t.Helper()
		status, body := taskCall(e, owner.key, "codex:worker", "POST", path+"/land", map[string]any{"attempt_id": attemptID})
		e.must(want, status, body, "landing authorization")
		return body
	}
	setCommits("def456", "abc123")
	land(403)
	setCommits("abc123", "def456")
	land(403)
	setCommits("def456", "def456")
	land(403)
	setCommits("abc123", "abc123")
	var grant struct {
		ExportURL string `json:"export_url"`
		Token     string `json:"token"`
	}
	if err := json.Unmarshal(land(200), &grant); err != nil {
		t.Fatal(err)
	}
	setCommits("def456", "def456")
	land(403)
	status, body = e.do(nil, "", "GET", grant.ExportURL, nil, map[string]string{"Authorization": "Bearer " + grant.Token})
	e.must(403, status, body, "an outstanding token cannot export a different commit")
	status, body = taskCall(e, owner.key, "codex:worker", "POST", path+"/transition", map[string]any{"to": "completed", "attempt_id": attemptID, "main_commit": "fedcba98"})
	e.must(409, status, body, "cannot complete a changed landing")
}

func TestVerificationFailuresReachNeedsAttentionAtDefaultLimit(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	status, body := taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{"repo": "memro", "title": "verification limit", "brief": "stop repeated failures", "machine": "verify-host", "assignee": "any:codex"})
	e.must(201, status, body, "create task with default retry policy")
	var created struct {
		ID          string `json:"id"`
		RetryPolicy struct {
			MaxAttempts int `json:"max_attempts"`
		} `json:"retry_policy"`
	}
	if err := json.Unmarshal(body, &created); err != nil {
		t.Fatal(err)
	}
	if created.RetryPolicy.MaxAttempts != 2 {
		t.Fatalf("default retry_policy.max_attempts=%d, want 2", created.RetryPolicy.MaxAttempts)
	}
	registerTaskWorker(e, owner.key, "verify-host", "verify-runner", 1)
	status, body = taskCall(e, owner.key, "codex:verify", "POST", "/coordination/tasks/"+created.ID+"/claim", map[string]any{"machine": "verify-host", "session": "codex:verify", "idempotency_key": "verify-limit"})
	e.must(200, status, body, "claim verification task")
	var claimed taskView
	if err := json.Unmarshal(body, &claimed); err != nil {
		t.Fatal(err)
	}
	attemptID := claimed.Attempt.AttemptID
	status, body = taskCall(e, owner.key, "codex:verify", "POST", "/coordination/tasks/"+created.ID+"/transition", map[string]any{"to": "running", "attempt_id": attemptID})
	e.must(200, status, body, "start verification task")
	failure := map[string]any{"to": "running", "attempt_id": attemptID, "note": map[string]any{"kind": "verification_failed", "reason": "tests_failed", "summary": "verification failed"}, "result": map[string]any{"branch": "codex/verify", "commit": "abc123", "tests": map[string]any{"command": "go test ./...", "status": "failed", "exit_code": 1, "summary": "test failed"}, "summary": "work pending", "verification": map[string]any{"commit": "abc123", "base": "base123", "is_descendant": true, "diff_files": []string{"server/tasks.go"}, "tests": map[string]any{"command": "go test ./...", "status": "failed", "exit_code": 1, "summary": "test failed"}, "verified_by": "memrod@verify-host", "at": "2026-12-23T00:00:00Z"}}}
	for i, wantState := range []string{"running", "needs_attention"} {
		status, body = taskCall(e, owner.key, "codex:verify", "POST", "/coordination/tasks/"+created.ID+"/transition", failure)
		e.must(200, status, body, "record verification failure")
		var updated taskView
		if err := json.Unmarshal(body, &updated); err != nil {
			t.Fatal(err)
		}
		if updated.State != wantState {
			t.Fatalf("after verification failure %d, state=%s want %s", i+1, updated.State, wantState)
		}
	}
	status, body = taskCall(e, owner.key, "codex:verify", "GET", "/coordination/tasks/"+created.ID+"/events", nil)
	e.must(200, status, body, "read verification failure events")
	var events struct {
		Events []struct {
			Type string  `json:"type"`
			To   *string `json:"to"`
		} `json:"events"`
	}
	if err := json.Unmarshal(body, &events); err != nil {
		t.Fatal(err)
	}
	failures := 0
	for _, event := range events.Events {
		if event.Type == "verification_failed" {
			failures++
			if failures == 2 && (event.To == nil || *event.To != "needs_attention") {
				t.Fatalf("second verification event to=%v, want needs_attention", event.To)
			}
		}
	}
	if failures != 2 {
		t.Fatalf("verification_failed event count=%d, want 2", failures)
	}
}

// #361: a verification sent with a task verifier key is trusted, so a
// review:none task auto-approves; the worker's own key can't use it.
func TestTrustedVerifierKeyAutoApprovesReviewNone(t *testing.T) {
	e := setup(t, func(d *api.Deps) { d.TaskBundles = taskBundleFixture{} })
	team, owner := e.newTeam()
	code, b := e.do(nil, "", "POST", "/api-keys", j(map[string]any{"name": "dispatcher verifier", "team_id": team, "task_verifier": true}),
		map[string]string{"Authorization": "Bearer " + owner.session})
	e.must(200, code, b, "create verifier key")
	var vk struct{ Key string }
	_ = json.Unmarshal(b, &vk)

	status, body := taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "trusted verification", "brief": "a verifier key verifies", "review": "none", "assignee": "any:codex",
	})
	e.must(201, status, body, "create task")
	var task taskView
	_ = json.Unmarshal(body, &task)
	registerTaskWorker(e, owner.key, "trust-host", "trust-host", 1)
	status, body = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/claim", map[string]any{
		"machine": "trust-host", "session": "codex:worker", "idempotency_key": "trust-1",
	})
	e.must(200, status, body, "claim task")
	_ = json.Unmarshal(body, &task)
	attempt := task.Attempt.AttemptID
	status, body = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{"to": "running", "attempt_id": attempt})
	e.must(200, status, body, "start task")
	verification := map[string]any{
		"commit": "abc123", "base": "base123", "is_descendant": true, "diff_files": []string{"src/app.go"},
		"tests": map[string]any{"command": "go test ./...", "status": "passed", "exit_code": 0, "summary": "ok"}, "verified_by": "memrod@trust-host", "at": "2026-12-25T00:00:00Z",
	}
	// The worker's own key can't verify.
	status, body = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/verify", map[string]any{"attempt_id": attempt, "verification": verification})
	e.must(403, status, body, "worker key cannot verify")
	// The verifier key can, for the current attempt only.
	status, body = taskCall(e, vk.Key, "memrod:verifier", "POST", "/coordination/tasks/"+task.ID+"/verify", map[string]any{"attempt_id": "att_stale", "verification": verification})
	e.must(409, status, body, "stale attempt")
	status, body = taskCall(e, vk.Key, "memrod:verifier", "POST", "/coordination/tasks/"+task.ID+"/verify", map[string]any{"attempt_id": attempt, "verification": verification})
	e.must(200, status, body, "trusted verification")

	// The worker moves to review with its own (self-reported) report: the trusted one stays, and review:none approves.
	verification["verified_by"] = "memrod@worker-controlled"
	status, body = taskCall(e, owner.key, "codex:worker", "POST", "/coordination/tasks/"+task.ID+"/transition", map[string]any{
		"to": "review_required", "attempt_id": attempt, "result": map[string]any{"commit": "abc123", "verification": verification},
	})
	e.must(200, status, body, "submit for review")
	var got struct {
		State  string `json:"state"`
		Result struct {
			Verification struct {
				SelfReported bool   `json:"self_reported"`
				VerifiedBy   string `json:"verified_by"`
			} `json:"verification"`
		} `json:"result"`
	}
	_ = json.Unmarshal(body, &got)
	if got.State != "approved" || got.Result.Verification.SelfReported || got.Result.Verification.VerifiedBy != "memrod@trust-host" {
		t.Fatalf("trusted verification did not auto-approve: %s", body)
	}
}

func TestStaleTaskReturnCannotUndoPickupBySameSession(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	status, body := taskCall(e, owner.key, "codex:creator", "POST", "/coordination/tasks", map[string]any{
		"repo": "memro", "title": "shared task", "brief": "retry pickup", "assignee": "codex:runner",
	})
	e.must(201, status, body, "create assigned task")
	type snapshot struct {
		Revision  *int64 `json:"assignment_revision"`
		Assignee  string `json:"assignee"`
		ID        string `json:"id"`
		UpdatedAt string `json:"updated_at"`
	}
	var task snapshot
	if err := json.Unmarshal(body, &task); err != nil || task.Revision == nil {
		t.Fatalf("missing task version: %s", body)
	}
	route := "/coordination/tasks/" + task.ID
	restore := map[string]any{"assignee": "any:codex", "expected_assignee": "codex:runner", "expected_assignment_revision": *task.Revision}
	status, body = taskCall(e, owner.key, "codex:runner", "PUT", route, map[string]any{"paths": []string{"cli/other.js"}})
	e.must(200, status, body, "edit paths while pickup is being cancelled")
	status, body = taskCall(e, owner.key, "codex:runner", "PUT", route, restore)
	e.must(200, status, body, "return task with current version")
	status, body = taskCall(e, owner.key, "codex:runner", "PUT", route, map[string]any{"assignee": "codex:runner", "expected_assignee": "any:codex"})
	e.must(200, status, body, "same session picks up task again")
	var pickup snapshot
	if err := json.Unmarshal(body, &pickup); err != nil || pickup.Revision == nil || *pickup.Revision <= *task.Revision || pickup.UpdatedAt == "" {
		t.Fatalf("missing new assignment version: %s", body)
	}
	status, body = taskCall(e, owner.key, "codex:runner", "PUT", route, restore)
	e.must(409, status, body, "retry with old version must not undo new pickup")
	status, body = taskCall(e, owner.key, "codex:runner", "GET", route, nil)
	e.must(200, status, body, "read task after rejected retry")
	var stored snapshot
	if err := json.Unmarshal(body, &stored); err != nil || stored.Assignee != "codex:runner" || stored.UpdatedAt != pickup.UpdatedAt ||
		stored.Revision == nil || *stored.Revision != *pickup.Revision {
		t.Fatalf("stale return changed the assignment: %s", body)
	}
}

func TestPoolPickupRequiresReadyUnderAssignmentLock(t *testing.T) {
	e := setup(t)
	_, owner := e.newTeam()
	type poolTask struct {
		taskView
		Revision *int64 `json:"assignment_revision"`
	}
	create := func(title string) poolTask {
		t.Helper()
		status, body := taskCall(e, owner.key, "codex:creator", "POST", "/coordination/tasks", map[string]any{
			"repo": "memro", "title": title, "brief": "pool pickup", "assignee": "any:codex",
		})
		e.must(201, status, body, "create ready task")
		var task poolTask
		if err := json.Unmarshal(body, &task); err != nil || task.State != "ready" || task.Revision == nil {
			t.Fatalf("expected ready task: %s", body)
		}
		return task
	}
	prerequisite, task := create("prerequisite"), create("review")
	route := "/coordination/tasks/" + task.ID
	status, body := taskCall(e, owner.key, "codex:creator", "PUT", route, map[string]any{"after": []string{prerequisite.ID}})
	e.must(200, status, body, "add unfinished prerequisite after pool read")
	pickup := map[string]any{"assignee": "codex:runner", "expected_assignee": task.Assignee, "expected_assignment_revision": *task.Revision, "require_ready": true}
	status, body = taskCall(e, owner.key, "codex:runner", "PUT", route, pickup)
	e.must(409, status, body, "automatic pickup must wait")
	status, body = taskCall(e, owner.key, "codex:creator", "GET", route, nil)
	e.must(200, status, body, "read unchanged queued task")
	var queued taskView
	if err := json.Unmarshal(body, &queued); err != nil || queued.State != "queued" || queued.Assignee != task.Assignee {
		t.Fatalf("pool assignment changed: %s", body)
	}
	delete(pickup, "require_ready")
	status, body = taskCall(e, owner.key, "codex:creator", "PUT", route, pickup)
	e.must(200, status, body, "manual assignment still allowed with the original revision")

	readyRoute := "/coordination/tasks/" + prerequisite.ID
	pickup["require_ready"] = true
	pickup["expected_assignment_revision"] = *prerequisite.Revision
	status, body = taskCall(e, owner.key, "codex:runner", "PUT", readyRoute, pickup)
	e.must(200, status, body, "ready pool task can still be picked up")
	status, body = taskCall(e, owner.key, "codex:runner", "PUT", readyRoute, map[string]any{"assignee": "codex:other", "require_ready": true})
	e.must(400, status, body, "ready condition requires an expected owner")
}
