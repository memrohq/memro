// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"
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
