// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDispatcherCorrectionFeedback(t *testing.T) {
	const earlier = `{"type":"review_decision","to":"changes_requested","attempt_id":"att_current","note":"old instructions"}`
	for _, tc := range []struct {
		name, events, want string
	}{
		{"latest round", earlier + `,{"type":"review_decision","to":"changes_requested","attempt_id":"att_current","note":"fix tests"},{"type":"plan_registered","note":"ignore"}`, "fix tests"},
		{"empty note supersedes old instructions", earlier + `,{"type":"review_decision","to":"changes_requested","attempt_id":"att_current","note":""}`, ""},
		{"only prior attempt", `{"type":"review_decision","to":"changes_requested","attempt_id":"att_old","note":"from another attempt"}`, ""},
		{"approval is not feedback", `{"type":"review_decision","to":"approved","attempt_id":"att_current","note":"looks good"}`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/coordination/tasks/tsk_test/events" || r.Header.Get("X-Session-Id") != "codex:worker" {
					t.Errorf("unexpected event request %s", r.URL.Path)
				}
				fmt.Fprintf(w, `{"events":[%s]}`, tc.events)
			}))
			defer srv.Close()
			d := taskCoordinator{m: &memro{api: srv.URL, key: "test", client: srv.Client()}, attemptID: "att_current", workerSession: "codex:worker"}
			got, err := d.latestReviewNote(t.Context(), "tsk_test")
			if got != tc.want || err != nil {
				t.Fatalf("got %q, %v", got, err)
			}
		})
	}
}

func TestDispatcherRetriesCorrectionAfterFeedbackOutage(t *testing.T) {
	t.Run("matching decision", func(t *testing.T) { checkCorrectionRetry(t, true) })
	t.Run("no matching decision", func(t *testing.T) { checkCorrectionRetry(t, false) })
}

func checkCorrectionRetry(t *testing.T, hasDecision bool) {
	home := t.TempDir()
	t.Setenv("MEMRO_HOME", home)
	t.Setenv("HOME", home)
	t.Setenv("MEMROD_VERIFIER_KEY", "")
	t.Setenv("MEMRO_LAND_TEST_COMMAND", "")
	root, base := fakeTaskRepo(t)
	oldSend, oldInterval := taskSend, dispatchEvery
	defer func() { taskSend, dispatchEvery = oldSend, oldInterval }()
	dispatchEvery = time.Millisecond
	taskSend = func(_ context.Context, to, text, from string) error {
		if to != "codex:worker" || strings.Contains(text, "correct the ranking") != hasDecision || strings.Contains(text, "private-value") || (!hasDecision && strings.Contains(text, "Reviewer requested")) {
			return fmt.Errorf("unexpected correction for %s: %s", to, text)
		}
		return os.WriteFile(filepath.Join(memroDir("worktrees"), "repo-task-tsk_test", "ranking.txt"), []byte("fixed"), 0600)
	}
	var reads, polls atomic.Int32
	transitions := make(chan string, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/coordination/tasks/tsk_test":
			fmt.Fprintf(w, `{"base":"%s","id":"tsk_test","state":"changes_requested","assignee":"codex:worker","attempt":{"attempt_id":"att_current","worker":{"session":"codex:worker"}}}`, base)
		case "/coordination/tasks/tsk_test/events":
			if reads.Add(1) == 1 {
				http.Error(w, "try later", 503)
				return
			}
			if !hasDecision {
				io.WriteString(w, `{"events":[]}`)
				return
			}
			io.WriteString(w, `{"events":[{"type":"review_decision","attempt_id":"att_current","to":"changes_requested","note":"correct the ranking token=private-value"}]}`)
		case "/coordination/tasks/tsk_test/transition":
			var body struct {
				To        string
				AttemptID string `json:"attempt_id"`
				Result    struct{ Commit string }
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.AttemptID != "att_current" {
				t.Errorf("transition: %v, %s", err, body.AttemptID)
			}
			if body.To == "review_required" && (body.Result.Commit == "" || body.Result.Commit == base) {
				t.Error("missing corrected commit")
			}
			transitions <- body.To
			io.WriteString(w, "{}")
		case "/coordination/active":
			state := "working"
			if polls.Add(1) > 1 {
				state = "idle"
			}
			fmt.Fprintf(w, `{"claims":[{"resource":"agents/codex:worker","status":{"state":"%s"}}]}`, state)
		default:
			t.Errorf("unexpected mutation %s", r.URL.Path)
			http.Error(w, "unexpected", 400)
		}
	}))
	defer srv.Close()
	d := taskCoordinator{m: &memro{api: srv.URL, key: "test", client: srv.Client()}}
	err := d.runTask(t.Context(), coordinatedTask{ID: "tsk_test"}, root, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "review feedback") {
		t.Fatalf("expected retryable review feedback failure, got %v", err)
	}

	if len(transitions) != 0 || reads.Load() != 1 {
		t.Fatal("dispatcher changed state before recovering feedback")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if err := d.runTask(ctx, coordinatedTask{ID: "tsk_test"}, root, io.Discard); err != nil {
		t.Fatal(err)
	}
	if len(transitions) != 2 || <-transitions != "running" || <-transitions != "review_required" {
		t.Fatal("expected running then review_required on retry")
	}
}
