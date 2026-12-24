// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"
)

func stuckStatus(session, state, reason string, since time.Time) Lease {
	raw, _ := json.Marshal(agentState{state, since, reason})
	return Lease{Resource: "agents/" + session, HolderSession: session, Status: raw}
}

func TestStuckWaitCycleWithoutTasks(t *testing.T) {
	now := time.Now()
	// A local file hook, a cloud claim and shared resource holders. Only
	// the second shared holder participates in the cycle.
	local := []Presence{{Session: "a", Resource: "repo/src", Since: now.Add(-time.Minute)}}
	claims := []Lease{{HolderSession: "b", Resource: "db/prod", CreatedAt: now.Add(-time.Minute)}}
	holds := []Intent{{Session: "other", Resource: "device", Mode: "shared"}, {Session: "c", Resource: "device", Mode: "shared"}, {Session: "observer", Resource: "device", Mode: "advisory"}}
	waits := []CoordinationEvent{
		{Session: "a", Holder: "b", Resource: "db/prod", Outcome: "claim-blocked", At: now},
		{Session: "b", Holder: "other", Resource: "device", Outcome: "claim-blocked", Detail: "shared", At: now},
		{Session: "c", Holder: "a", Resource: "repo/src/file", Outcome: "waiting", At: now},
		{Session: "d", Holder: "a", Resource: "repo/src/file", Outcome: "deny", At: now},
	}
	scan := func() []Stuck { return detectStuck(now, claims, local, holds, waits, nil) }
	got := scan()
	if len(got) != 1 || got[0].Kind != "wait_cycle" || !slices.Equal(got[0].recipients(), []string{"a", "b", "c"}) || len(got[0].Waits) != 3 {
		t.Fatalf("cycle = %+v", got)
	}
	for _, part := range []string{"a waits for db/prod held by b", "c waits for repo/src held by a", "memro unclaim db/prod --from b", "memro send b"} {
		if !strings.Contains(got[0].Message, part) {
			t.Error(got[0].Message)
		}
	}
	id := got[0].noticeID("scope", "a")
	slices.Reverse(waits)
	if scan()[0].noticeID("scope", "a") != id || got[0].noticeID("scope", "b") == id || got[0].noticeID("other", "a") == id {
		t.Fatal("delivery must be stable per scope, episode and recipient")
	}
	holds[1].Mode = "advisory"
	if len(scan()) != 0 {
		t.Fatal("advisory hold created a cycle")
	}
	holds[1].Mode = "shared"
	local[0].Since = now.Add(time.Second)
	if len(scan()) != 0 {
		t.Fatal("a new lease inherited a previous wait")
	}
	local = nil
	if len(scan()) != 0 {
		t.Fatal("released hold still blocks")
	}
}

func TestStuckIdleHold(t *testing.T) {
	now := time.Now()
	t.Setenv("MEMRO_STUCK_HOLD_MINUTES", "")
	t.Setenv("MEMRO_STUCK_QUESTION_MINUTES", "60")
	wait := []CoordinationEvent{{Session: "a", Holder: "b", Resource: "repo/file", Outcome: "deny", At: now}}
	check := func(state string, age time.Duration, events []CoordinationEvent, want int) {
		t.Helper()
		leases := []Lease{{Resource: "repo/file", HolderSession: "b", CreatedAt: now.Add(-time.Hour)}, stuckStatus("b", state, "", now.Add(-age))}
		got := detectStuck(now, leases, nil, nil, events, nil)
		if len(got) != want || (want == 1 && (got[0].Kind != "idle_hold" || !slices.Equal(got[0].Sessions, []string{"a", "b"}))) {
			t.Errorf("%s %s = %+v", state, age, got)
		}
	}
	check("working", time.Hour, wait, 0)
	check("idle", time.Hour, nil, 0)
	check("idle", 14*time.Minute, wait, 0)
	check("idle", 16*time.Minute, wait, 1)
	check("waiting_for_you", 16*time.Minute, wait, 1)
	t.Setenv("MEMRO_STUCK_HOLD_MINUTES", "3")
	check("idle", 4*time.Minute, wait, 1)
	wait[0].Outcome = "waited"
	check("idle", 4*time.Minute, wait, 0)
}

func TestStuckUnanswered(t *testing.T) {
	now := time.Now()
	t.Setenv("MEMRO_STUCK_QUESTION_MINUTES", "")
	check := func(age time.Duration, reason string, want int) {
		t.Helper()
		got := detectStuck(now, []Lease{stuckStatus("a", "waiting_for_you", reason, now.Add(-age))}, nil, nil, nil, nil)
		if len(got) != want || (want == 1 && (got[0].Kind != "unanswered" || !got[0].NeedsHuman || !slices.Equal(got[0].recipients(), []string{"user", "a"}))) {
			t.Errorf("%s %s = %+v", age, reason, got)
		}
	}
	check(9*time.Minute, "approval", 0)
	check(11*time.Minute, "question", 1)
	check(11*time.Minute, "May I run the command?", 1)
	check(11*time.Minute, "conflict", 0)
	t.Setenv("MEMRO_STUCK_QUESTION_MINUTES", "2")
	check(3*time.Minute, "approval", 1)
	check(0, "question", 0)
}

func TestStuckTaskDependencies(t *testing.T) {
	now := time.Now()
	t.Setenv("MEMRO_STUCK_QUESTION_MINUTES", "10")
	tasks := []stuckTask{
		{id: "one", session: "a", state: "queued", after: []string{"two"}},
		{id: "two", session: "b", state: "blocked", after: []string{"one"}},
		{id: "three", session: "c", state: "queued", after: []string{"one"}},
	}
	scan := func() []Stuck { return detectStuck(now, nil, nil, nil, nil, tasks) }
	got := scan()
	if len(got) != 1 || got[0].Kind != "task_cycle" || !slices.Equal(got[0].Tasks, []string{"one", "two"}) || !slices.Equal(got[0].Sessions, []string{"a", "b"}) {
		t.Fatalf("cycle = %+v", got)
	}
	tasks[1].state = "completed"
	if len(scan()) != 0 {
		t.Fatal("completed dependency blocks")
	}
	for _, state := range []string{"waiting_for_input", "review_required"} {
		tasks[2].state = state
		tasks[2].since = now.Add(-11 * time.Minute)
		got = scan()
		if len(got) != 1 || !got[0].NeedsHuman || !slices.Equal(got[0].Tasks, []string{"three"}) {
			t.Fatalf("%s = %+v", state, got)
		}
	}
}

func TestStuckLocalFileCycle(t *testing.T) {
	now := time.Now()
	local := []Presence{{Session: "a", Resource: "repo/a"}, {Session: "b", Resource: "repo/b"}}
	waits := []CoordinationEvent{
		{Session: "b", Holder: "a", Resource: "repo/a", Outcome: "waiting", At: now},
		{Session: "a", Holder: "b", Resource: "repo/b", Outcome: "waiting", At: now},
	}
	got := detectStuck(now, nil, local, nil, waits, nil)
	if len(got) != 1 || len(got[0].Waits) != 2 || !strings.Contains(got[0].Message, "memro send b") || strings.Contains(got[0].Message, "memro unclaim") {
		t.Fatalf("local hold advice = %+v", got)
	}
}
