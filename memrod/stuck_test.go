// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

type stuckTransport func(*http.Request) (*http.Response, error)

func (f stuckTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestStuckAdviceDoesNotStartATurn(t *testing.T) {
	t.Setenv("MEMRO_HOME", t.TempDir())
	session := "codex:test"
	since := time.Now().UTC().Add(-11 * time.Minute)
	m := &memro{api: "https://memro.test", client: &http.Client{Transport: stuckTransport(func(r *http.Request) (*http.Response, error) {
		reply := "{}"
		switch r.URL.Path {
		case "/coordination/claim":
			var claim struct {
				Status struct {
					State string    `json:"state"`
					Since time.Time `json:"state_since"`
				} `json:"status"`
			}
			if err := json.NewDecoder(r.Body).Decode(&claim); err != nil {
				t.Fatal(err)
			}
			if claim.Status.State != "waiting_for_you" || !claim.Status.Since.Equal(since) {
				t.Errorf("renewal reset waiting status: %+v", claim)
			}
		case "/coordination/active":
			reply = `{"intents":[{"id":"notice","resource":"inbox/codex:test","session_id":"memro-stuck","intent":"Review the wait"}]}`
		default:
			t.Fatalf("unexpected request %s", r.URL)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(reply))}, nil
	})}}
	ctx := context.Background()
	if err := m.setStatus(ctx, session, t.TempDir(), "waiting for you", "Approve", since); err != nil {
		t.Fatal(err)
	}
	if got, err := m.answers(ctx, session, true); err != nil || len(got) != 0 {
		t.Fatalf("idle listener took advice: %v %v", got, err)
	}
	if _, err := os.Stat(sessionFile("seen", session, ".json")); !os.IsNotExist(err) {
		t.Fatal("listener marked advice seen before a prompt")
	}
}
