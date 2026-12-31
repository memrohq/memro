// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

func TestCoordinationTimelineAndMachineFreshness(t *testing.T) {
	e := setup(t)
	a, sessionToken := e.dashboardSession(fmt.Sprintf("timeline-%d@example.com", time.Now().UnixNano()))
	userID := mustUserID(t, e, a.id)
	scope := store.CoordinationScopeKey(uuid.Nil, &userID, a.id)
	ctx := context.Background()
	if err := e.st.AddCoordinationEvents(ctx, scope, a.id, []store.CoordinationEvent{{
		Session: "agent-session-a", Tool: "edit", Outcome: "deny", Resource: "memro/server/api.go", Detail: "claim required",
	}}); err != nil {
		t.Fatal(err)
	}
	if err := e.st.SetShareActivity(ctx, scope, true); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.AddActivity(ctx, scope, []store.Activity{{Session: "agent-session-a", Kind: "step", Text: "opened api.go"}}); err != nil {
		t.Fatal(err)
	}
	if err := e.st.ReplacePresence(ctx, scope, "machine-a", []store.Presence{{Session: "agent-session-a", Resource: "agents/agent-session-a"}}); err != nil {
		t.Fatal(err)
	}

	code, body := e.do(nil, "", "GET", "/coordination/timeline?session=agent-session-a", nil, bearer(sessionToken))
	e.must(200, code, body, "coordination timeline")
	var got struct {
		Session  string                   `json:"session"`
		Timeline []store.TimelineEntry    `json:"timeline"`
		Machines []store.MachineFreshness `json:"machines"`
	}
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	if got.Session != "agent-session-a" || len(got.Timeline) != 2 {
		t.Fatalf("timeline response = %s", body)
	}
	if got.Machines == nil || len(got.Machines) != 1 || got.Machines[0].Machine != "machine-a" || !got.Machines[0].Fresh {
		t.Fatalf("machine freshness response = %s", body)
	}
}

func TestWarningReceiptsAreScopedAndCountedOnce(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	a, token := e.dashboardSession(fmt.Sprintf("receipts-%d@example.com", time.Now().UnixNano()))
	_, other := e.dashboardSession(fmt.Sprintf("other-%d@example.com", time.Now().UnixNano()))
	user := mustUserID(t, e, a.id)
	scope := store.CoordinationScopeKey(uuid.Nil, &user, a.id)
	const recipient = "codex:receiver"
	const peer = "codex:sender"
	const metric = "memro_coordination_warning_delivery_seconds"
	before := histogramCount(t, metric)
	if sent, err := e.st.NotifyConflictPair(ctx, scope, a.id, peer, recipient, "app/main.go", "edit", "check the file"); err != nil || !sent {
		t.Fatalf("file warning: sent=%v err=%v", sent, err)
	}
	conflict := store.SymbolConflict{Repo: "app", Symbol: "parse", ChangedBy: peer, UsedBy: recipient, Severity: "high"}
	if sent, err := e.st.NotifySymbolConflict(ctx, scope, a.id, conflict); err != nil || !sent {
		t.Fatalf("symbol warning: sent=%v err=%v", sent, err)
	}
	ordinary, err := e.st.LogIntent(ctx, scope, "inbox/"+recipient, a.id, peer, "ordinary message", time.Hour, false)
	if err != nil {
		t.Fatal(err)
	}
	read := func(session string) []uuid.UUID {
		t.Helper()
		code, body := taskCall(e, token, session, "GET", "/coordination/active?resource=inbox/"+session, nil)
		e.must(200, code, body, "read inbox")
		var got struct {
			Intents []store.Intent `json:"intents"`
		}
		if err := json.Unmarshal(body, &got); err != nil {
			t.Fatal(err)
		}
		var ids []uuid.UUID
		for _, it := range got.Intents {
			if it.WarningPending {
				ids = append(ids, it.ID)
			}
		}
		return ids
	}
	ids := read(recipient)
	if len(ids) != 2 {
		t.Fatalf("want two pending conflict notices, got %v", ids)
	}
	// The local coordinator must receive the marker too. Sync itself cannot
	// prove that the recipient hook consumed a notice.
	code, body := taskCall(e, token, recipient, "POST", "/coordination/sync", map[string]string{"machine_id": "test-receipts"})
	e.must(200, code, body, "sync warnings")
	var synced struct {
		Intents []store.Intent `json:"intents"`
	}
	if err := json.Unmarshal(body, &synced); err != nil {
		t.Fatal(err)
	}
	var pending int
	for _, msg := range synced.Intents {
		if msg.WarningPending && msg.Resource == "inbox/"+recipient {
			pending++
		}
	}
	if pending != 2 {
		t.Fatalf("sync returned %d pending warnings, want two", pending)
	}
	post := func(key, session string, ids []uuid.UUID, want int) {
		t.Helper()
		code, body := taskCall(e, key, session, "POST", "/coordination/warning-receipts", map[string]any{"ids": ids})
		e.must(want, code, body, "warning receipt")
	}
	post(token, recipient, nil, 400)
	post(token, recipient, make([]uuid.UUID, 51), 400)
	post(other, recipient, ids, 204)
	post(token, peer, ids, 204)
	post(token, recipient, []uuid.UUID{ordinary.ID, uuid.New()}, 204)
	if got := histogramCount(t, metric) - before; got != 0 {
		t.Fatalf("unexpected observations before delivery: %d", got)
	}
	post(token, recipient, []uuid.UUID{ids[0], ids[0], ids[1]}, 204)
	post(token, recipient, ids, 204)
	if got := histogramCount(t, metric) - before; got != 2 {
		t.Fatalf("got %d observations, want two", got)
	}
	if len(read(recipient)) != 0 || len(read(peer)) != 2 {
		t.Fatal("a receipt must clear only its recipient's pending markers")
	}
	entries, _, err := e.st.CoordinationTimeline(ctx, scope, recipient, 10)
	if err != nil || len(entries) != 2 || entries[0].Outcome != "warning-received" || entries[1].Outcome != "warning-received" {
		t.Fatalf("receipt timeline = %+v, err = %v", entries, err)
	}
	expired := read(peer)
	if _, err := e.st.Pool.Exec(ctx, `UPDATE coordination_intents SET expires_at=NOW() WHERE scope_key=$1`, scope); err != nil {
		t.Fatal(err)
	}
	post(token, peer, expired, 204)
	if got := histogramCount(t, metric) - before; got != 2 {
		t.Fatal("counted expired warnings")
	}
}

func TestCoordinationHealthScopeAndSamples(t *testing.T) {
	e := setup(t)
	a, token := e.dashboardSession(fmt.Sprintf("health-%d@example.com", time.Now().UnixNano()))
	user := mustUserID(t, e, a.id)
	scope := store.CoordinationScopeKey(uuid.Nil, &user, a.id)
	ctx := t.Context()
	e.st.RecordHealth(ctx, "another-scope", a.id, "hidden", "block_stale")
	for _, outcome := range []string{"block", "block_stale", "overlap-override"} {
		e.st.RecordHealth(ctx, scope, a.id, "one", outcome)
	}
	if err := e.st.AddCoordinationEvents(ctx, scope, a.id, []store.CoordinationEvent{
		{Session: "one", Outcome: "hook-timing", Tool: "linux/PreToolUse", Detail: "22 ms"},
		{Session: "one", Outcome: "warning-received", Detail: "90 ms · id"},
		{Session: "one", Outcome: "warning-received", Detail: uuid.NewString()},
	}); err != nil {
		t.Fatal(err)
	}
	code, body := e.do(nil, "", "GET", "/coordination/health?days=7", nil, bearer(token))
	e.must(200, code, body, "health")
	var got store.CoordinationReport
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Sessions) != 1 || got.Sessions[0] != "one" {
		t.Fatalf("sessions %+v", got.Sessions)
	}
	want := map[string]float64{"hook/linux/PreToolUse": 22, "stale_block_pct": 50, "overlap_override": 1, "warning_ms": 90}
	for _, s := range got.Series {
		if v, ok := want[s.Metric]; !ok || v != s.Value || s.Metric == "warning_ms" && s.Samples != 1 {
			t.Fatalf("sample %+v", s)
		}
		delete(want, s.Metric)
	}
	if len(want) != 0 {
		t.Fatalf("missing %v: %s", want, body)
	}
	code, body = e.do(nil, "", "GET", "/coordination/health?days=900", nil, bearer(token))
	e.must(400, code, body, "bounded reporting period")
}

func TestHealthCountsOneLostAndRecoveredAttempt(t *testing.T) {
	e := setup(t)
	f := runningRecoveryTask(e)
	f.expire(e)
	status, body := f.recover(e, "resume")
	e.must(200, status, body, "recover once")
	status, body = taskCall(e, f.owner.key, "codex:inspect", "GET", "/coordination/health", nil)
	e.must(200, status, body, "read team health")
	var got store.CoordinationReport
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	seen := map[string]int64{}
	for _, sample := range got.Series {
		seen[sample.Metric] += sample.Samples
	}
	if seen["lost_attempt"] != 1 || seen["recovery_ms"] != 1 {
		t.Fatalf("missing task recovery: %s", body)
	}
}
