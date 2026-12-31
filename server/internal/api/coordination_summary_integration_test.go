// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

// The summary reports what agents did in a period: PRs once each, the agent
// waiting for you with its failed tests, a lost and retried task, the
// conflicts caught (not diagnostics), and cost (#294).
func TestCoordinationSummary(t *testing.T) {
	e := setup(t)
	f := runningRecoveryTask(e)
	agentCall := func(session, method, path string, body any) {
		t.Helper()
		status, b := taskCall(e, f.owner.key, session, method, path, body)
		e.must(200, status, b, method+" "+path)
	}
	agentCall("claude-code:aa", "POST", "/coordination/claim", map[string]any{"resource": "agents/claude-code:aa", "intent": "fix login",
		"status": map[string]any{"state": "waiting_for_you", "task": "fix login", "results": map[string]any{"tests": map[string]any{"ok": false, "command": "npm test"}}}})
	for i, intent := range []string{"opened https://github.com/o/r/pull/1", "opened https://github.com/o/r/pull/1", "merged https://github.com/o/r/pull/1", "opened ftp://elsewhere"} {
		agentCall("claude-code:aa", "POST", "/coordination/claim", map[string]any{"resource": "inbox/memro-pr/" + string(rune('a'+i)), "intent": intent, "ttl_seconds": 7200})
	}
	agentCall("claude-code:aa", "POST", "/coordination/events", map[string]any{"events": []map[string]any{
		{"session": "claude-code:aa", "tool": "claude-code", "outcome": "deny", "resource": "memro/a.go", "holder": "codex:bb"},
		{"session": "claude-code:aa", "tool": "claude-code", "outcome": "hook-done"},
	}})
	status, b := humanTaskCall(e, f.owner.session, f.team, "POST", "/coordination/spend/report", map[string]any{"event_id": "cost-1", "run_id": "run-1", "amount_usd": 0.25})
	e.must(200, status, b, "report spend")
	f.expire(e)
	status, b = f.recover(e, "retry")
	e.must(200, status, b, "retry lost task")

	status, b = humanTaskCall(e, f.owner.session, f.team, "GET", "/coordination/summary?since=1h", nil)
	e.must(200, status, b, "summary")
	var got struct {
		PRs     []struct{ Action, URL, Session string }
		Waiting []struct {
			Session, Task string
			Tests         struct{ OK bool }
		} `json:"waiting_for_you"`
		Tasks struct {
			Counts   map[string]int
			Problems []struct{ Title, State, Note string }
		}
		Conflicts map[string]int
		Spend     struct {
			TotalUSD float64 `json:"total_usd"`
		}
	}
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.PRs) != 2 || got.PRs[0].Action != "opened" || got.PRs[1].Action != "merged" || got.PRs[0].Session != "claude-code:aa" {
		t.Fatalf("prs = %+v, want opened then merged, once each", got.PRs)
	}
	if len(got.Waiting) != 1 || got.Waiting[0].Session != "claude-code:aa" || got.Waiting[0].Task != "fix login" || got.Waiting[0].Tests.OK {
		t.Fatalf("waiting = %+v", got.Waiting)
	}
	if got.Tasks.Counts["needs_attention"] != 1 || got.Tasks.Counts["retried"] != 1 || got.Tasks.Counts["running"] != 1 {
		t.Fatalf("task counts = %v", got.Tasks.Counts)
	}
	if len(got.Tasks.Problems) != 1 || got.Tasks.Problems[0].Title != "recover" || got.Tasks.Problems[0].Note == "" {
		t.Fatalf("task problems = %+v", got.Tasks.Problems)
	}
	if len(got.Conflicts) != 1 || got.Conflicts["deny"] != 1 {
		t.Fatalf("conflicts = %v, want only deny", got.Conflicts)
	}
	if got.Spend.TotalUSD != 0.25 {
		t.Fatalf("spend = %v", got.Spend.TotalUSD)
	}

	for _, bad := range []string{"0s", "40d", "soon", "-1h"} {
		status, b = humanTaskCall(e, f.owner.session, f.team, "GET", "/coordination/summary?since="+bad, nil)
		e.must(400, status, b, "bad since "+bad)
	}
}

// Exercise the intent route used by cli/src/pr-events.js, including an
// expired notice, a mirrored revision, and another update to the same PR.
func TestCoordinationSummaryPRIntents(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	scope := "team:" + team.String()
	ctx := context.Background()
	const url = "https://github.com/o/r/pull/7"
	resource := func(id int) string { return fmt.Sprintf("inbox/memro-pr/%024x", id) }
	post := func(id int, intent string) {
		t.Helper()
		code, body := taskCall(e, owner.key, "codex:mac", "POST", "/coordination/intent", map[string]any{
			"resource": resource(id), "intent": intent, "session_id": "codex:mac", "ttl_seconds": 7200,
		})
		e.must(200, code, body, "post PR intent")
	}
	post(1, "opened "+url)
	post(2, "updated "+url)
	post(3, "updated "+url)
	post(4, "closed "+url)
	post(5, "merged "+url+" trailing text")
	post(6, "merged https://github.com/o/r/issues/7")
	post(7, "opened https://github.com/o/r/pull/99")
	if _, err := e.st.Pool.Exec(ctx, `UPDATE coordination_intents SET expires_at=NOW()-INTERVAL '1 hour',
		created_at=CASE WHEN resource=$2 THEN NOW()-INTERVAL '3 hours' ELSE NOW()-INTERVAL '13 hours' END
		WHERE scope_key=$1 AND resource IN ($2,$3)`, scope, resource(1), resource(7)); err != nil {
		t.Fatal(err)
	}
	if err := e.st.ReplacePresence(ctx, scope, "windows", []store.Presence{
		{Session: "codex:mac", Resource: resource(2), Intent: "updated " + url},
		{Session: "codex:win", Resource: resource(8), Intent: "merged " + url},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.LogIntent(ctx, "personal:another-user", resource(9), "other", "other", "opened https://github.com/o/r/pull/8", time.Hour, false); err != nil {
		t.Fatal(err)
	}
	read := func() store.CoordinationSummary {
		t.Helper()
		code, body := humanTaskCall(e, owner.session, team, "GET", "/coordination/summary?since=12h", nil)
		e.must(200, code, body, "read PR summary")
		var got store.CoordinationSummary
		if err := json.Unmarshal(body, &got); err != nil {
			t.Fatal(err)
		}
		return got
	}
	got := read()
	if got.PRCount != 4 || len(got.PRs) != 4 {
		t.Fatalf("want open, two revisions and merge, got %d %+v", got.PRCount, got.PRs)
	}
	for i, action := range []string{"opened", "updated", "updated", "merged"} {
		p := got.PRs[i]
		if p.Action != action || p.URL != url || (i < 3 && p.Session != "codex:mac") || (i == 3 && p.Session != "codex:win") {
			t.Fatalf("unexpected entry %d: %+v", i, p)
		}
	}

	// A busy period reports the full count and keeps the latest changes.
	var batch []store.Presence
	for i := 10; i < 110; i++ {
		batch = append(batch, store.Presence{Session: "codex:linux", Resource: resource(i), Intent: fmt.Sprintf("opened https://github.com/o/r/pull/%d", i)})
	}
	if err := e.st.ReplacePresence(ctx, scope, "linux", batch); err != nil {
		t.Fatal(err)
	}
	got = read()
	if got.PRCount != 104 || len(got.PRs) != 100 {
		t.Fatalf("got %d of %d changes, want 100 of 104", len(got.PRs), got.PRCount)
	}
	for _, p := range got.PRs {
		if p.Session != "codex:linux" {
			t.Fatalf("older change displaced a recent one: %+v", p)
		}
	}
}
