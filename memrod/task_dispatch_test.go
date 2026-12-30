// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeTaskAPI struct {
	mu                  sync.Mutex
	tasks               map[string]*fakeTask
	workers             map[string]registeredWorker
	questions           chan string
	claims              []string
	trans               []string
	events              []string
	eventRows           []map[string]any
	repoRoot            string
	enforceCapabilities bool
	bundleReads         int
	staleClaimKey       string
	staleClaimStatus    int
	claimKeys           []string
}

var fakeLegalTransitions = map[string]map[string]bool{
	"queued":            {"ready": true, "blocked": true, "cancelled": true},
	"ready":             {"claimed": true, "blocked": true, "cancelled": true},
	"claimed":           {"running": true, "failed": true, "needs_attention": true, "cancelled": true},
	"running":           {"running": true, "waiting_for_input": true, "review_required": true, "failed": true, "needs_attention": true},
	"waiting_for_input": {"running": true, "failed": true, "needs_attention": true},
	"review_required":   {"changes_requested": true, "approved": true},
	"changes_requested": {"running": true, "needs_attention": true, "cancelled": true},
	"approved":          {"landing": true},
	"landing":           {"completed": true, "failed": true, "needs_attention": true},
	"needs_attention":   {},
	"blocked":           {"cancelled": true},
	"failed":            {"cancelled": true},
	"cancelled":         {},
	"completed":         {},
}

func fakeTransitionAllowed(from, to string) bool { return fakeLegalTransitions[from][to] }

func fakeWorkerCanClaim(workers map[string]registeredWorker, task *fakeTask, machine string) bool {
	requiredTool := task.Requires.Tool
	if requiredTool == "" && strings.HasPrefix(task.Assignee, "any:") {
		requiredTool = strings.TrimPrefix(task.Assignee, "any:")
	}
	for _, worker := range workers {
		if worker.Machine != machine || worker.SlotsFree < 1 {
			continue
		}
		toolOK, commitOK := requiredTool == "", !task.Requires.CanCommit
		for _, tool := range worker.Tools {
			if tool.Kind == requiredTool {
				toolOK = true
			}
			if tool.CanCommit {
				commitOK = true
			}
		}
		if !toolOK || !commitOK {
			continue
		}
		reposOK := true
		for _, required := range task.Requires.Repos {
			found := false
			for _, repo := range worker.Repos {
				if repo == required {
					found = true
					break
				}
			}
			if !found {
				reposOK = false
				break
			}
		}
		if reposOK {
			return true
		}
	}
	return false
}

type fakeTask struct {
	ID          string  `json:"id"`
	Title       string  `json:"title"`
	Brief       string  `json:"brief"`
	State       string  `json:"state"`
	Base        string  `json:"base"`
	Machine     string  `json:"machine"`
	Assignee    string  `json:"assignee"`
	Review      string  `json:"review"`
	Reviewer    string  `json:"reviewer,omitempty"`
	TestCommand *string `json:"test_command"`
	Requires    struct {
		Tool      string   `json:"tool"`
		Repos     []string `json:"repos"`
		CanCommit bool     `json:"can_commit"`
	} `json:"requires"`
	RetryPolicy struct {
		MaxAttempts int `json:"max_attempts"`
	} `json:"retry_policy"`
	VerificationFailures int            `json:"-"`
	LastNote             any            `json:"-"`
	After                []string       `json:"after"`
	Attempt              *taskAttempt   `json:"attempt"`
	ClaimKey             string         `json:"-"`
	Result               map[string]any `json:"result,omitempty"`
	Question             map[string]any `json:"question,omitempty"`
}

func (f *fakeTaskAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.URL.Path == "/coordination/claim" || r.URL.Path == "/coordination/release" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if r.URL.Path == "/coordination/workers" {
		var worker registeredWorker
		_ = json.NewDecoder(r.Body).Decode(&worker)
		if f.workers == nil {
			f.workers = map[string]registeredWorker{}
		}
		f.workers[worker.WorkerID] = worker
		now := time.Now().UTC()
		_ = json.NewEncoder(w).Encode(map[string]any{"worker_id": worker.WorkerID, "machine": worker.Machine, "tools": worker.Tools,
			"repos": worker.Repos, "slots_free": worker.SlotsFree, "heartbeat_at": now, "lease_expires_at": now.Add(90 * time.Second)})
		return
	}
	if strings.HasPrefix(r.URL.Path, "/bundles/") && r.Method == http.MethodGet {
		if r.Header.Get("Authorization") != "Bearer bundle-token" || f.repoRoot == "" {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		f.bundleReads++
		bundle, err := os.CreateTemp("", "memro-fake-*.bundle")
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		name := bundle.Name()
		bundle.Close()
		defer os.Remove(name)
		cmd := exec.Command("git", "-C", f.repoRoot, "bundle", "create", name, "--all")
		if output, err := cmd.CombinedOutput(); err != nil {
			http.Error(w, string(output), http.StatusInternalServerError)
			return
		}
		data, err := os.ReadFile(name)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		_, _ = w.Write(data)
		return
	}
	if r.URL.Path == "/coordination/tasks" && r.Method == http.MethodGet {
		state := r.URL.Query().Get("state")
		rows := []fakeTask{}
		for _, t := range f.tasks {
			if state == "" || t.State == state {
				rows = append(rows, *t)
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"tasks": rows})
		return
	}
	if r.URL.Path == "/coordination/tasks" && r.Method == http.MethodPost {
		var body struct {
			Title       string   `json:"title"`
			Brief       string   `json:"brief"`
			After       []string `json:"after"`
			Machine     string   `json:"machine"`
			Assignee    string   `json:"assignee"`
			Review      string   `json:"review"`
			TestCommand *string  `json:"test_command"`
			Requires    struct {
				Tool      string   `json:"tool"`
				Repos     []string `json:"repos"`
				CanCommit bool     `json:"can_commit"`
			} `json:"requires"`
			RetryPolicy struct {
				MaxAttempts int `json:"max_attempts"`
			} `json:"retry_policy"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		id, state := "first", "queued"
		if strings.Contains(body.Title, "Follow-up") {
			id, state = "dependent", "queued"
		}
		if strings.Contains(body.Title, "Hosted") {
			id = "hosted"
		}
		if len(body.After) == 0 {
			state = "ready"
		}
		t := &fakeTask{ID: id, Title: body.Title, Brief: body.Brief, After: body.After, Machine: body.Machine, Assignee: body.Assignee, Review: body.Review, TestCommand: body.TestCommand, Requires: body.Requires, State: state}
		t.RetryPolicy.MaxAttempts = body.RetryPolicy.MaxAttempts
		f.tasks[id] = t
		f.events = append(f.events, id+":created")
		if state == "ready" {
			f.events = append(f.events, id+":ready")
		}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(t)
		return
	}
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if len(parts) < 3 || parts[0] != "coordination" || parts[1] != "tasks" {
		http.NotFound(w, r)
		return
	}
	t := f.tasks[parts[2]]
	if t == nil {
		http.NotFound(w, r)
		return
	}
	if len(parts) == 3 && r.Method == http.MethodGet {
		_ = json.NewEncoder(w).Encode(t)
		return
	}
	if len(parts) == 4 && parts[3] == "events" && r.Method == http.MethodGet {
		_ = json.NewEncoder(w).Encode(map[string]any{"events": f.eventRows, "next": nil})
		return
	}
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	if len(parts) == 6 && parts[3] == "attempts" && parts[5] == "heartbeat" {
		if t.Attempt == nil || parts[4] != t.Attempt.ID || str(body["attempt_id"]) != t.Attempt.ID {
			http.Error(w, "stale attempt", http.StatusConflict)
			return
		}
		t.Attempt.HeartbeatAt = time.Now().UTC()
		w.WriteHeader(http.StatusNoContent)
		return
	}
	switch {
	case len(parts) == 4 && parts[3] == "claim":
		claimKey := str(body["idempotency_key"])
		f.claimKeys = append(f.claimKeys, claimKey)
		if claimKey == f.staleClaimKey {
			// Mirrors ClaimTask replaying a prior idempotency row after recovery:
			// the task is ready and GetTask has no current attempt.
			if f.staleClaimStatus == http.StatusConflict {
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"error":"stale_attempt"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(t)
			return
		}
		if f.enforceCapabilities && !fakeWorkerCanClaim(f.workers, t, str(body["machine"])) {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":"not_capable"}`))
			return
		}
		if t.State != "ready" {
			if t.ClaimKey == str(body["idempotency_key"]) && t.Attempt != nil {
				_ = json.NewEncoder(w).Encode(t)
				return
			}
			http.Error(w, "task already claimed or targeted elsewhere", http.StatusConflict)
			return
		}
		if t.Machine != "" && t.Machine != body["machine"] {
			http.Error(w, "task already claimed or targeted elsewhere", http.StatusConflict)
			return
		}
		t.State, t.Machine = "claimed", str(body["machine"])
		t.ClaimKey = str(body["idempotency_key"])
		t.Attempt = &taskAttempt{ID: "att_" + t.ID}
		t.Attempt.ClaimedAt, t.Attempt.HeartbeatAt, t.Attempt.LeaseExpiresAt = time.Now().UTC(), time.Now().UTC(), time.Now().UTC().Add(time.Minute)
		t.Attempt.Worker.Machine, t.Attempt.Worker.Session = t.Machine, "key:test"
		t.Attempt.Worker.Kind = str(body["kind"])
		f.claims = append(f.claims, t.ID)
		f.trans = append(f.trans, t.ID+":claimed")
		f.events = append(f.events, t.ID+":claimed:"+t.Attempt.ID)
		_ = json.NewEncoder(w).Encode(t)
	case len(parts) == 4 && parts[3] == "transition":
		if t.Attempt == nil || str(body["attempt_id"]) != t.Attempt.ID {
			http.Error(w, "stale attempt", http.StatusConflict)
			return
		}
		to := str(body["to"])
		from := t.State
		if !fakeTransitionAllowed(from, to) {
			http.Error(w, "illegal transition", http.StatusConflict)
			return
		}
		verificationFailure := false
		if to == "running" {
			if note, ok := body["note"].(map[string]any); ok && note["kind"] == "verification_failed" {
				verificationFailure = true
				t.VerificationFailures++
				if t.VerificationFailures > t.RetryPolicy.MaxAttempts {
					t.State = "needs_attention"
				} else {
					t.State = "running"
				}
				f.eventRows = append(f.eventRows, map[string]any{"type": "verification_failed", "task_id": t.ID, "attempt_id": t.Attempt.ID, "from": "running", "to": t.State, "note": note})
				f.events = append(f.events, t.ID+":verification_failed")
			} else {
				t.State = to
			}
		} else {
			t.State = to
		}
		if result, ok := body["result"].(map[string]any); ok {
			t.Result = result
		}
		if mainCommit := str(body["main_commit"]); mainCommit != "" {
			if t.Result == nil {
				t.Result = map[string]any{}
			}
			t.Result["main_commit"] = mainCommit
			t.Result["commit"] = mainCommit
		}
		t.LastNote = body["note"]
		f.trans = append(f.trans, t.ID+":"+from+">"+to)
		f.events = append(f.events, t.ID+":"+to)
		if !verificationFailure {
			f.eventRows = append(f.eventRows, map[string]any{"type": "state_changed", "task_id": t.ID, "attempt_id": t.Attempt.ID, "from": from, "to": t.State})
		}
		if to == "completed" {
			for _, dep := range f.tasks {
				for _, after := range dep.After {
					if after == t.ID {
						dep.Base = str(body["main_commit"])
						dep.State = "ready"
					}
				}
			}
		}
		w.WriteHeader(http.StatusNoContent)
	case len(parts) == 4 && parts[3] == "land":
		if t.State != "approved" || t.Attempt == nil || str(body["attempt_id"]) != t.Attempt.ID {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":"stale_attempt"}`))
			return
		}
		t.State = "landing"
		f.events = append(f.events, t.ID+":landing")
		_ = json.NewEncoder(w).Encode(map[string]string{"export_url": "/bundles/" + t.ID, "token": "bundle-token"})
	case len(parts) == 4 && parts[3] == "question":
		if t.Attempt == nil || str(body["attempt_id"]) != t.Attempt.ID {
			http.Error(w, "stale attempt", http.StatusConflict)
			return
		}
		if !fakeTransitionAllowed(t.State, "waiting_for_input") {
			http.Error(w, "illegal transition", http.StatusConflict)
			return
		}
		t.State = "waiting_for_input"
		t.Question = map[string]any{"text": body["text"], "kind": body["kind"], "asked_at": time.Now().UTC().Format(time.RFC3339Nano), "answer": ""}
		f.events = append(f.events, t.ID+":question_asked")
		select {
		case f.questions <- t.ID:
		default:
		}
		w.WriteHeader(http.StatusNoContent)
	case len(parts) == 4 && parts[3] == "answer":
		if r.Header.Get("Authorization") != "Bearer human" {
			http.Error(w, `{"error":"human_session_required"}`, http.StatusForbidden)
			return
		}
		if t.Question == nil {
			http.Error(w, "no open question", http.StatusConflict)
			return
		}
		t.Question["answer"] = body["answer"]
		f.events = append(f.events, t.ID+":answered")
		w.WriteHeader(http.StatusNoContent)
	case len(parts) == 4 && parts[3] == "review":
		if r.Header.Get("Authorization") != "Bearer human" {
			http.Error(w, `{"error":"human_session_required"}`, http.StatusForbidden)
			return
		}
		to := "approved"
		if str(body["decision"]) == "changes" {
			to = "changes_requested"
		}
		if !fakeTransitionAllowed(t.State, to) {
			http.Error(w, "illegal transition", http.StatusConflict)
			return
		}
		t.State = to
		f.events = append(f.events, t.ID+":review_decision:"+to)
		w.WriteHeader(http.StatusNoContent)
	default:
		http.NotFound(w, r)
	}
}

func TestTaskLifecycleTransitionTable(t *testing.T) {
	for from, allowed := range fakeLegalTransitions {
		for to := range fakeLegalTransitions {
			want := allowed[to]
			if got := fakeTransitionAllowed(from, to); got != want {
				t.Errorf("%s -> %s = %v, want %v", from, to, got, want)
			}
		}
	}
}

func fakeTaskRepo(t *testing.T) (string, string) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "-q"}, {"-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-q", "-m", "base"}} {
		if out, err := exec.Command("git", append([]string{"-C", root}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s: %v", args, out, err)
		}
	}
	return root, git(root, "rev-parse", "HEAD")
}

func TestTaskDispatcherQuestionReviewLandAndDependencyBase(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("MEMRO_HOME", home)
	t.Setenv("MEMROD_FAKE", "task-dispatch")
	t.Setenv("MEMRO_HUMAN_SESSION_TOKEN", "human")
	root, base := fakeTaskRepo(t)
	api := &fakeTaskAPI{questions: make(chan string, 2), tasks: map[string]*fakeTask{}, repoRoot: root}
	srv := httptest.NewServer(api)
	defer srv.Close()
	t.Setenv("MEMRO_API_URL", srv.URL)
	t.Setenv("MEMRO_API_KEY", "test")
	m := &memro{api: srv.URL, key: "test", client: srv.Client()}
	d := taskCoordinator{m: m, machine: "local-host"}
	for _, body := range []map[string]any{
		{"title": "Needs question", "brief": "answer the prompt", "assignee": "any:claude", "review": "human"},
		{"title": "Follow-up", "brief": "build on parent", "after": []string{"first"}, "assignee": "any:claude", "review": "human"},
		{"title": "Hosted task", "brief": "remote workspace", "machine": "workspace:ws-1", "assignee": "any:claude"},
	} {
		if err := d.m.call(context.Background(), "/coordination/tasks", body, "", nil); err != nil {
			t.Fatalf("create fake task: %v", err)
		}
	}
	api.tasks["first"].Base = base
	var out bytes.Buffer
	answerDone := make(chan error, 1)
	go func() {
		var id string
		select {
		case id = <-api.questions:
		case <-time.After(10 * time.Second):
			answerDone <- fmt.Errorf("dispatcher did not post a task question; output: %s", out.String())
			return
		}
		body, _ := json.Marshal(map[string]string{"answer": "Use the standard package."})
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/coordination/tasks/"+id+"/answer", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer human")
		resp, err := srv.Client().Do(req)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode != http.StatusNoContent {
				err = fmt.Errorf("answer returned %d", resp.StatusCode)
			}
		}
		answerDone <- err
	}()
	oldLand := taskLand
	taskLand = func(_ context.Context, worktree, _, _ string) ([]byte, error) {
		branch := git(worktree, "branch", "--show-current")
		cmd := exec.Command("git", "-C", root, "merge", "--ff-only", branch)
		return cmd.CombinedOutput()
	}
	defer func() { taskLand = oldLand }()
	dispatchCtx, cancelDispatch := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancelDispatch()
	if err := d.dispatch(dispatchCtx, root, &out, true); err != nil {
		t.Fatalf("first dispatch: %v\n%s", err, out.String())
	}
	select {
	case err := <-answerDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for answer goroutine")
	}
	first := api.tasks["first"]
	if first.State != "review_required" || first.Result["commit"] == nil {
		t.Fatalf("first task after answer: %#v", first)
	}
	verification, ok := first.Result["verification"].(map[string]any)
	if !ok || str(verification["verified_by"]) != "memrod@local-host" || len(verification["diff_files"].([]any)) == 0 {
		t.Fatalf("dispatcher verification missing: %#v", first.Result)
	}
	if first.Question["kind"] != "question" || first.Question["answer"] != "Use the standard package." {
		t.Fatalf("question lifecycle: %#v", first.Question)
	}
	human := &memro{api: srv.URL, key: "human", client: srv.Client()}
	if err := human.call(context.Background(), "/coordination/tasks/first/review", map[string]string{"decision": "approve", "note": "looks good"}, "", nil); err != nil {
		t.Fatal(err)
	}
	if err := d.dispatch(context.Background(), root, &out, true); err != nil {
		t.Fatalf("approve/land/dependent dispatch: %v\n%s", err, out.String())
	}
	if first.State != "completed" {
		t.Fatalf("first state = %s", first.State)
	}
	if api.bundleReads != 0 {
		t.Fatalf("local approved landing bundle reads = %d; want 0", api.bundleReads)
	}
	dep := api.tasks["dependent"]
	if dep.State != "review_required" {
		t.Fatalf("dependent state = %s", dep.State)
	}
	firstCommit := str(first.Result["commit"])
	depWT := filepath.Join(memroDir("worktrees"), "repo-task-dependent")
	if got := git(depWT, "rev-parse", "HEAD^"); got != firstCommit {
		t.Fatalf("dependent parent = %s; want landed commit %s", got, firstCommit)
	}
	if api.tasks["hosted"].State != "ready" {
		t.Fatalf("local dispatcher claimed hosted workspace task: %#v", api.tasks["hosted"])
	}
	var firstEvents []string
	for _, event := range api.events {
		if strings.HasPrefix(event, "first:") {
			firstEvents = append(firstEvents, strings.TrimPrefix(event, "first:"))
		}
	}
	wantEvents := []string{"created", "ready", "claimed:att_first", "running", "question_asked", "answered", "running", "review_required", "review_decision:approved", "landing", "completed"}
	if strings.Join(firstEvents, ",") != strings.Join(wantEvents, ",") {
		t.Fatalf("first task events = %v; want %v", firstEvents, wantEvents)
	}
	if strings.Join(api.claims, ",") != "first,dependent" {
		t.Fatalf("claims = %v", api.claims)
	}
}

func TestTaskVerificationRejectsNonDescendantCommit(t *testing.T) {
	root, base := fakeTaskRepo(t)
	if err := os.WriteFile(filepath.Join(root, "base.txt"), []byte("base\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if output, err := exec.Command("git", "-C", root, "add", "base.txt").CombinedOutput(); err != nil {
		t.Fatalf("git add: %s: %v", output, err)
	}
	if output, err := exec.Command("git", "-C", root, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "descendant base").CombinedOutput(); err != nil {
		t.Fatalf("git commit: %s: %v", output, err)
	}
	if _, err := verifyTaskResult(context.Background(), root, root, git(root, "rev-parse", "HEAD"), base, "", "host"); err == nil {
		t.Fatal("verification accepted a commit that is not a descendant of base")
	} else {
		var verificationErr *verificationError
		if !errors.As(err, &verificationErr) || verificationErr.Reason != "not_descendant" {
			t.Fatalf("verification error = %v, want not_descendant", err)
		}
	}
}

func TestTaskVerificationRejectsEmptyDiff(t *testing.T) {
	root, base := fakeTaskRepo(t)
	_, err := verifyTaskResult(context.Background(), root, root, base, base, "", "host")
	var verificationErr *verificationError
	if !errors.As(err, &verificationErr) || verificationErr.Reason != "empty_diff" {
		t.Fatalf("verification error = %v, want empty_diff", err)
	}
}

func TestTaskDispatcherFailedLandStoresOutput(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("MEMRO_HOME", home)
	root, base := fakeTaskRepo(t)
	api := &fakeTaskAPI{questions: make(chan string, 1), tasks: map[string]*fakeTask{"bad": {ID: "bad", State: "approved", Base: base, Attempt: &taskAttempt{ID: "att_bad"}, Result: map[string]any{"branch": "memro/task-bad", "commit": base}}}, repoRoot: root}
	srv := httptest.NewServer(api)
	defer srv.Close()
	d := taskCoordinator{m: &memro{api: srv.URL, key: "test", client: srv.Client()}, machine: "local-host"}
	oldLand := taskLand
	taskLand = func(context.Context, string, string, string) ([]byte, error) {
		return []byte("combined tests failed: assertion 42"), errors.New("exit status 1")
	}
	defer func() { taskLand = oldLand }()
	var out bytes.Buffer
	if err := d.dispatch(context.Background(), root, &out, true); err != nil {
		t.Fatal(err)
	}
	if api.tasks["bad"].State != "failed" || !strings.Contains(out.String(), "assertion 42") {
		t.Fatalf("failed land state/output = %s / %q", api.tasks["bad"].State, out.String())
	}
	note, _ := api.tasks["bad"].LastNote.(map[string]any)
	if note["kind"] != "land_failed" || !strings.Contains(str(note["summary"]), "assertion 42") {
		t.Fatalf("failed land note = %#v", api.tasks["bad"].LastNote)
	}
}

func TestTaskVerificationFailureRetriesThenNeedsAttention(t *testing.T) {
	serverTask := &fakeTask{ID: "verify", State: "running", Base: "base", Attempt: &taskAttempt{ID: "att_verify"}}
	serverTask.RetryPolicy.MaxAttempts = 1
	api := &fakeTaskAPI{questions: make(chan string, 1), tasks: map[string]*fakeTask{"verify": serverTask}}
	srv := httptest.NewServer(api)
	defer srv.Close()
	d := taskCoordinator{m: &memro{api: srv.URL, key: "worker", client: srv.Client()}, machine: "host", attemptID: "att_verify", workerSession: "claude:12345678"}
	oldVerify := taskVerify
	taskVerify = func(context.Context, string, string, string, string, string, string) (taskVerification, error) {
		var v taskVerification
		v.Commit, v.Base, v.Tests.Command, v.Tests.Status, v.Tests.ExitCode = "commit", "base", "npm test", "failed", 1
		v.Tests.Summary = "2 tests failed: expected true"
		v.VerifiedBy, v.IsDescendant = "memrod@host", true
		return v, &verificationError{Reason: "tests_failed", Summary: "2 tests failed: expected true"}
	}
	defer func() { taskVerify = oldVerify }()
	task := coordinatedTask{ID: "verify", State: "running", Base: "base"}
	task.RetryPolicy.MaxAttempts = 1
	for failure := 1; failure <= 2; failure++ {
		err := d.completedWork(context.Background(), task, "branch", "commit", "/unused", "/unused", io.Discard)
		if failure == 1 {
			if !errors.Is(err, errTaskVerification) || serverTask.State != "running" {
				t.Fatalf("first verification failure: state=%s err=%v", serverTask.State, err)
			}
		} else if err == nil || errors.Is(err, errTaskVerification) || serverTask.State != "needs_attention" {
			t.Fatalf("second verification failure: state=%s err=%v", serverTask.State, err)
		}
	}
	if len(api.eventRows) != 2 {
		t.Fatalf("verification audit rows = %#v", api.eventRows)
	}
	firstNote, _ := api.eventRows[0]["note"].(map[string]any)
	if api.eventRows[0]["type"] != "verification_failed" || api.eventRows[0]["to"] != "running" || api.eventRows[1]["to"] != "needs_attention" || firstNote["kind"] != "verification_failed" || firstNote["reason"] != "tests_failed" {
		t.Fatalf("verification audit rows = %#v", api.eventRows)
	}
	if api.tasks["verify"].Result["summary"] != "Dispatcher verification failed." {
		t.Fatalf("verification result = %#v", api.tasks["verify"].Result)
	}
}

func TestTaskClaimRejectsWorkersWithoutCapabilities(t *testing.T) {
	cases := []struct {
		name   string
		worker registeredWorker
	}{
		{"tool mismatch", registeredWorker{WorkerID: "wkr_codex", Machine: "host", Tools: []workerTool{{Kind: "codex"}}, Repos: []string{"memro"}, SlotsFree: 1}},
		{"no free slot", registeredWorker{WorkerID: "wkr_busy", Machine: "host", Tools: []workerTool{{Kind: "claude"}}, Repos: []string{"memro"}, SlotsFree: 0}},
		{"repo mismatch", registeredWorker{WorkerID: "wkr_other", Machine: "host", Tools: []workerTool{{Kind: "claude"}}, Repos: []string{"other"}, SlotsFree: 1}},
	}
	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			serverTask := &fakeTask{ID: fmt.Sprintf("cap-%d", i), State: "ready", Assignee: "any:claude"}
			serverTask.Requires.Tool = "claude"
			serverTask.Requires.Repos = []string{"memro"}
			api := &fakeTaskAPI{tasks: map[string]*fakeTask{serverTask.ID: serverTask}, workers: map[string]registeredWorker{tc.worker.WorkerID: tc.worker}, enforceCapabilities: true}
			srv := httptest.NewServer(api)
			defer srv.Close()
			d := taskCoordinator{m: &memro{api: srv.URL, key: "worker", client: srv.Client()}, machine: "host"}
			if _, err := d.claim(context.Background(), coordinatedTask{ID: serverTask.ID, State: "ready"}); !errors.Is(err, errTaskNotCapable) {
				t.Fatalf("claim error = %v; want handled not_capable", err)
			}
			if serverTask.State != "ready" {
				t.Fatalf("not-capable task was claimed: %s", serverTask.State)
			}
		})
	}
	matching := &fakeTask{ID: "cap-match", State: "ready", Assignee: "any:claude"}
	matching.Requires.Tool, matching.Requires.Repos = "claude", []string{"memro"}
	api := &fakeTaskAPI{tasks: map[string]*fakeTask{matching.ID: matching}, workers: map[string]registeredWorker{"wkr_claude": {WorkerID: "wkr_claude", Machine: "host", Tools: []workerTool{{Kind: "claude"}}, Repos: []string{"memro"}, SlotsFree: 1}}, enforceCapabilities: true}
	srv := httptest.NewServer(api)
	defer srv.Close()
	d := taskCoordinator{m: &memro{api: srv.URL, key: "worker", client: srv.Client()}, machine: "host"}
	if _, err := d.claim(context.Background(), coordinatedTask{ID: matching.ID, State: "ready"}); err != nil {
		t.Fatalf("capable worker claim failed: %v", err)
	}
}

func TestTaskClaimIsAtomic(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("MEMRO_HOME", home)
	api := &fakeTaskAPI{questions: make(chan string, 1), tasks: map[string]*fakeTask{"one": {ID: "one", State: "ready"}}}
	srv := httptest.NewServer(api)
	defer srv.Close()
	d := taskCoordinator{m: &memro{api: srv.URL, key: "test", client: srv.Client()}, machine: "local-host"}
	dOther := taskCoordinator{m: d.m, machine: "another-host"}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, worker := range []taskCoordinator{d, dOther} {
		wg.Add(1)
		go func(worker taskCoordinator) {
			defer wg.Done()
			_, err := worker.claim(context.Background(), coordinatedTask{ID: "one"})
			results <- err
		}(worker)
	}
	wg.Wait()
	close(results)
	success := 0
	for err := range results {
		if err == nil {
			success++
		}
	}
	if success != 1 {
		t.Fatalf("successful claims = %d; want exactly one", success)
	}
}

func TestClaimRetryParsesServerTaskResponseAndUsesFreshKey(t *testing.T) {
	// coordinationTaskClaim returns the Task directly (not an envelope). The
	// attempt created by a retry is nested at task.attempt.attempt_id.
	const response = `{"id":"tsk_01J","repo":"memro","title":"Retry me","brief":"...","state":"claimed","after":[],"base":"main","assignee":"claude:worker","machine":"subal-mbp","review":"human","reviewer":null,"retry_policy":{"max_attempts":2,"on":[]},"attempt":{"attempt_id":"att_retry","worker":{"machine":"subal-mbp","session":"memrod:wkr_123","kind":"claude"},"claimed_at":"2026-12-23T04:12:03Z","heartbeat_at":"2026-12-23T04:12:03Z","lease_expires_at":"2026-12-23T04:17:03Z"},"question":null,"result":null,"blocked_reason":null,"created_by":{"kind":"human","user_id":"usr_9","name":"Subal"},"created_at":"2026-12-23T04:10:00Z","updated_at":"2026-12-23T04:12:03Z"}`
	attempt, err := decodeClaimAttempt(json.RawMessage(response), "local-fallback", "session:fallback", "codex")
	if err != nil {
		t.Fatalf("decode server claim response: %v", err)
	}
	if attempt.ID != "att_retry" || attempt.Worker.Machine != "subal-mbp" || attempt.Worker.Session != "memrod:wkr_123" || attempt.Worker.Kind != "claude" {
		t.Fatalf("decoded retry attempt = %#v", attempt)
	}

	const staleResponse = `{"id":"tsk_01J","repo":"memro","title":"Retry me","brief":"...","state":"ready","after":[],"base":"main","assignee":"any:claude","machine":"subal-mbp","review":"human","reviewer":null,"retry_policy":{"max_attempts":2,"on":[]},"test_command":null,"requires":{"tool":"claude","repos":null,"can_commit":null},"attempt":null,"question":null,"result":null,"blocked_reason":null,"created_by":{"kind":"human","user_id":"usr_9","name":"Subal"},"created_at":"2026-12-23T04:10:00Z","updated_at":"2026-12-23T04:12:03Z"}`
	if _, err := decodeClaimAttempt(json.RawMessage(staleResponse), "subal-mbp", "memrod:wkr_123", "claude"); !errors.Is(err, errTaskClaimMissingAttempt) {
		t.Fatalf("decode stale idempotent replay error = %v; want missing attempt", err)
	}

	before := coordinatedTask{ID: "tsk_01J", State: "ready", UpdatedAt: time.Date(2026, 12, 23, 4, 10, 0, 0, time.UTC)}
	for _, staleStatus := range []int{http.StatusOK, http.StatusConflict} {
		t.Run(fmt.Sprintf("stale replay status %d", staleStatus), func(t *testing.T) {
			api := &fakeTaskAPI{
				tasks:            map[string]*fakeTask{"tsk_01J": {ID: "tsk_01J", State: "ready", Assignee: "any:claude"}},
				staleClaimStatus: staleStatus,
			}
			server := httptest.NewServer(api)
			defer server.Close()
			worker := taskCoordinator{m: &memro{api: server.URL, key: "worker", client: server.Client()}, machine: "subal-mbp", workerSession: "memrod:wkr_123"}
			api.staleClaimKey, err = worker.idempotencyKey(before)
			if err != nil {
				t.Fatal(err)
			}
			claimed, err := worker.claim(context.Background(), before)
			if err != nil {
				t.Fatalf("claim after stale replay: %v", err)
			}
			if claimed.ID != "att_tsk_01J" || len(api.claimKeys) != 2 || api.claimKeys[0] == api.claimKeys[1] {
				t.Fatalf("claim fallback attempt=%#v keys=%v", claimed, api.claimKeys)
			}
		})
	}

	after := before
	after.UpdatedAt = time.Date(2026, 12, 23, 4, 12, 0, 0, time.UTC)
	d := taskCoordinator{machine: "subal-mbp"}
	firstKey, err := d.idempotencyKey(before)
	if err != nil {
		t.Fatal(err)
	}
	retryKey, err := d.idempotencyKey(after)
	if err != nil {
		t.Fatal(err)
	}
	if retryKey == firstKey {
		t.Fatalf("recovered task reused prior idempotency key %q", retryKey)
	}
}
