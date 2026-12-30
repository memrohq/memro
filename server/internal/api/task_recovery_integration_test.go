// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

type recoveryFixture struct {
	team          uuid.UUID
	owner         teammate
	path, attempt string
}

func runningRecoveryTask(e *env) recoveryFixture {
	e.t.Helper()
	team, owner := e.newTeam()
	status, body := taskCall(e, owner.key, "codex:create", "POST", "/coordination/tasks", map[string]string{
		"repo": "memro", "title": "recover", "brief": "preserve current work", "assignee": "any:codex",
	})
	e.must(201, status, body, "create task")
	task := recoveryTaskView(e.t, body)
	path := "/coordination/tasks/" + task.ID
	registerTaskWorker(e, owner.key, "host-a", "recovery-worker", 3)
	status, body = taskCall(e, owner.key, "codex:worker", "POST", path+"/claim", map[string]string{
		"machine": "host-a", "session": "codex:worker", "idempotency_key": "original",
	})
	e.must(200, status, body, "claim task")
	task = recoveryTaskView(e.t, body)
	if task.Attempt == nil || task.Attempt.AttemptID == "" {
		e.t.Fatal("claim did not create an attempt")
	}
	f := recoveryFixture{team, owner, path, task.Attempt.AttemptID}
	status, body = f.worker(e, "/transition", map[string]any{"to": "running"})
	e.must(200, status, body, "start task")
	return f
}

func recoveryTaskView(t *testing.T, b []byte) store.Task {
	t.Helper()
	var task store.Task
	if err := json.Unmarshal(b, &task); err != nil {
		t.Fatal(err)
	}
	return task
}

func (f recoveryFixture) worker(e *env, route string, req map[string]any) (int, []byte) {
	req["attempt_id"] = f.attempt
	return taskCall(e, f.owner.key, "codex:worker", "POST", f.path+route, req)
}

func (f recoveryFixture) expire(e *env) {
	e.t.Helper()
	_, err := e.st.Pool.Exec(context.Background(), "UPDATE coordination_task_attempts SET lease_expires_at=NOW()-INTERVAL '1 second' WHERE id=$1", f.attempt)
	if err != nil {
		e.t.Fatal(err)
	}
}

func (f recoveryFixture) recover(e *env, action string) (int, []byte) {
	return humanTaskCall(e, f.owner.session, f.team, "POST", f.path+"/recover", map[string]string{
		"action": action, "attempt_id": f.attempt, "note": "worker disconnected",
	})
}

func (f recoveryFixture) checkHistory(e *env, wantState string) []store.TaskEvent {
	e.t.Helper()
	status, body := taskCall(e, f.owner.key, "codex:worker", "GET", f.path+"/events", nil)
	e.must(200, status, body, "get recovery history")
	var history struct{ Events []store.TaskEvent }
	if err := json.Unmarshal(body, &history); err != nil {
		e.t.Fatal(err)
	}
	var gaps, recoveries int
	for _, event := range history.Events {
		switch event.Type {
		case "heartbeat_gap":
			gaps++
		case "recovered":
			recoveries++
			if gaps != 1 || event.Actor.Kind != "human" || event.Actor.UserID == nil || *event.Actor.UserID != f.owner.user.String() ||
				event.AttemptID == nil || *event.AttemptID != f.attempt || event.To == nil || *event.To != wantState {
				e.t.Fatalf("unexpected recovery event: %+v", event)
			}
		}
	}
	if gaps != 1 || recoveries != 1 {
		e.t.Fatalf("heartbeat gaps=%d recoveries=%d, want one each", gaps, recoveries)
	}
	return history.Events
}

func TestTaskRecoveryAfterRestartWithoutPolling(t *testing.T) {
	e := setup(t)
	f := runningRecoveryTask(e)
	e.srv.Close()
	f.expire(e)
	// A fresh API instance receives the recovery request before any GET.
	restarted := setup(t)
	status, body := f.recover(restarted, "resume")
	restarted.must(200, status, body, "resume expired attempt after restart")
	task := recoveryTaskView(t, body)
	if task.State != "running" || task.Attempt == nil || task.Attempt.AttemptID != f.attempt {
		t.Fatalf("resume changed attempt or lost work: %s", body)
	}
	status, body = f.recover(restarted, "resume")
	restarted.must(409, status, body, "duplicate resume after lost response")
	f.checkHistory(restarted, "running")
}

func TestTaskRecoveryHeartbeatQueuedBeforeExpiry(t *testing.T) {
	e := setup(t)
	f := runningRecoveryTask(e)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	tx, err := e.st.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	if _, err = tx.Exec(ctx, "SELECT id FROM coordination_tasks WHERE current_attempt_id=$1 FOR UPDATE", f.attempt); err != nil {
		t.Fatal(err)
	}
	// Hold the task row until the heartbeat transaction has started.
	// PostgreSQL NOW() in that transaction will predate the lease deadline.
	done := make(chan int, 1)
	go func() {
		status, _ := taskCall(e, f.owner.key, "codex:worker", "POST", f.path+"/attempts/"+f.attempt+"/heartbeat", nil)
		done <- status
	}()
	for {
		var waiting bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_locks WHERE NOT granted
			AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err = tx.Exec(ctx, "UPDATE coordination_task_attempts SET lease_expires_at=clock_timestamp() WHERE id=$1", f.attempt); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case status := <-done:
		if status != 409 {
			t.Fatalf("queued heartbeat renewed an expired lease: status %d, want 409", status)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	status, body := f.recover(e, "resume")
	e.must(200, status, body, "only human recovery renews the expired lease")
	f.checkHistory(e, "running")
}

func TestTaskRecoveryKeepsUnansweredQuestion(t *testing.T) {
	e := setup(t)
	f := runningRecoveryTask(e)
	status, body := f.worker(e, "/question", map[string]any{"text": "Run migrations?", "kind": "approval"})
	e.must(200, status, body, "ask question")
	f.expire(e)
	status, body = humanTaskCall(e, f.owner.session, f.team, "POST", f.path+"/answer", map[string]string{"attempt_id": f.attempt, "answer": "yes"})
	e.must(409, status, body, "a late answer cannot resume an expired worker")
	status, body = taskCall(e, f.owner.key, "codex:worker", "GET", f.path, nil)
	e.must(200, status, body, "observe lease expiry")
	e.srv.Close()
	restarted := setup(t)
	status, body = f.recover(restarted, "resume")
	restarted.must(200, status, body, "resume pending question")
	task := recoveryTaskView(t, body)
	if task.State != "waiting_for_input" || task.Question == nil || task.Question.Text != "Run migrations?" ||
		task.Question.Answer != nil || task.Attempt == nil || task.Attempt.AttemptID != f.attempt {
		t.Fatalf("resume bypassed or lost the question: %s", body)
	}
	status, body = f.worker(restarted, "/transition", map[string]any{"to": "running"})
	restarted.must(409, status, body, "worker cannot skip the pending answer")
	status, body = humanTaskCall(restarted, f.owner.session, f.team, "POST", f.path+"/answer", map[string]string{"attempt_id": f.attempt, "answer": "yes"})
	restarted.must(200, status, body, "answer restored question")
	task = recoveryTaskView(t, body)
	if task.State != "running" || task.Question == nil || task.Question.Answer == nil || *task.Question.Answer != "yes" {
		t.Fatalf("answer lost: %s", body)
	}
	f.checkHistory(restarted, "waiting_for_input")
}

func TestTaskRecoveryWorkerCannotResumeAfterVerificationLimit(t *testing.T) {
	e := setup(t)
	f := runningRecoveryTask(e)
	for i := 0; i < 2; i++ {
		status, body := f.worker(e, "/transition", map[string]any{
			"to": "running", "note": map[string]string{"kind": "verification_failed", "reason": "tests_failed"},
			"result": map[string]any{"commit": "abc123", "verification": map[string]any{
				"commit": "abc123", "base": "def456", "verified_by": "memrod@host-a", "tests": map[string]string{"status": "failed"},
			}},
		})
		e.must(200, status, body, "reach verification limit")
	}
	status, body := f.worker(e, "/transition", map[string]any{"to": "running"})
	e.must(409, status, body, "worker cannot self-resume from needs_attention")
	status, body = taskCall(e, f.owner.key, "codex:worker", "POST", f.path+"/attempts/"+f.attempt+"/heartbeat", nil)
	e.must(409, status, body, "a stopped worker cannot renew itself")
	status, body = f.recover(e, "resume")
	e.must(200, status, body, "human can re-lease the same attempt")
	task := recoveryTaskView(t, body)
	if task.Attempt == nil || task.Attempt.AttemptID != f.attempt || task.Result == nil || task.Result.Commit != "abc123" || task.State != "running" {
		t.Fatalf("missing work after human resume: %s", body)
	}
	status, body = taskCall(e, f.owner.key, "codex:worker", "POST", f.path+"/attempts/"+f.attempt+"/heartbeat", nil)
	e.must(200, status, body, "resumed worker can heartbeat")
}

func TestTaskRecoveryConcurrentRetryAcrossServers(t *testing.T) {
	e, peer := setup(t), setup(t)
	f := runningRecoveryTask(e)
	status, body := f.worker(e, "/question", map[string]any{"text": "Proceed with old work?", "kind": "approval"})
	e.must(200, status, body, "ask before retry")
	f.expire(e)
	// Two API replicas receive the same recovery action. Only one may
	// release the task for a new claim, even if the first response is lost.
	var statuses [2]int
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i, server := range []*env{e, peer} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			statuses[i], _ = f.recover(server, "retry")
		}()
	}
	close(start)
	wg.Wait()
	if statuses != [2]int{200, 409} && statuses != [2]int{409, 200} {
		t.Fatalf("concurrent retries returned %v, want one success and one conflict", statuses)
	}
	status, body = taskCall(peer, f.owner.key, "codex:replacement", "POST", f.path+"/claim",
		map[string]string{"session": "codex:replacement", "machine": "host-a", "idempotency_key": "replacement"})
	peer.must(200, status, body, "claim the single retry")
	task := recoveryTaskView(t, body)
	if task.Attempt == nil || task.Attempt.AttemptID == f.attempt || task.Question != nil {
		t.Fatalf("expected fresh attempt: %s", body)
	}
	status, body = f.recover(e, "retry")
	e.must(409, status, body, "old request cannot retry the replacement")
	status, body = f.worker(e, "/transition", map[string]any{"to": "failed"})
	e.must(409, status, body, "old worker cannot overwrite the replacement")
	status, body = taskCall(e, f.owner.key, "codex:worker", "GET", f.path, nil)
	e.must(200, status, body, "read surviving attempt")
	survivor := recoveryTaskView(t, body)
	if survivor.State != "claimed" || survivor.Attempt == nil || survivor.Attempt.AttemptID != task.Attempt.AttemptID {
		t.Fatalf("replacement lost after duplicate requests: %s", body)
	}
	events := f.checkHistory(peer, "ready")
	for _, event := range events {
		if event.Type == "question_asked" && event.AttemptID != nil && *event.AttemptID == f.attempt && event.Note == "Proceed with old work?" {
			return
		}
	}
	t.Fatal("retry lost the previous attempt's question from the audit history")
}
