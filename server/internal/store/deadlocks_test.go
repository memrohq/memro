// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func TestDeadlockClaimCycles(t *testing.T) {
	now := time.Now()
	for _, sessions := range [][]string{{"a", "b"}, {"a", "b", "c"}} {
		var claims []Lease
		var waits []CoordinationEvent
		for i, s := range sessions {
			next := sessions[(i+1)%len(sessions)]
			claims = append(claims, Lease{Resource: "repo/" + s, HolderSession: s, CreatedAt: now.Add(-time.Hour)})
			waits = append(waits, CoordinationEvent{Session: s, Holder: next, Resource: "repo/" + next, Outcome: "claim-blocked", At: now.Add(-longWait)})
		}
		got := detectStuck(now, claims, nil, nil, waits, nil)
		if len(got) != 1 || got[0].Kind != "wait_cycle" || !slices.Equal(got[0].Sessions, sessions) || len(got[0].Waits) != len(sessions) {
			t.Fatalf("want a single cycle for %v, got %+v", sessions, got)
		}
	}
}

func TestDeadlockMixedWait(t *testing.T) {
	now := time.Now()
	leases := []Lease{{Resource: "repo/lib", HolderSession: "a", CreatedAt: now.Add(-time.Hour)}}
	waits := []CoordinationEvent{
		{Session: "b", Holder: "a", Outcome: "waiting", Resource: "repo/lib/file", At: now},
		{Session: "observer", Holder: "a", Outcome: "deny", Resource: "repo/lib/file", At: now},
	}
	tasks := []stuckTask{
		{id: "build", session: "a", state: "queued", after: []string{"review"}, since: now},
		{id: "review", session: "b", state: "running", since: now},
	}
	scan := func() []Stuck { return detectStuck(now, leases, nil, nil, waits, tasks) }
	got := scan()
	if len(got) != 1 || got[0].Kind != "wait_cycle" || !slices.Equal(got[0].Sessions, []string{"a", "b"}) ||
		!slices.Equal(got[0].Tasks, []string{"build", "review"}) || !strings.Contains(got[0].Message, "build (a) waits for review (b)") {
		t.Fatalf("mixed cycle = %+v", got)
	}
	tasks[1].state = "completed"
	if got := scan(); len(got) != 0 {
		t.Fatalf("completed task blocks: %+v", got)
	}
	tasks[1].state = "running"
	leases = nil
	if got := scan(); len(got) != 0 {
		t.Fatalf("released claim blocks: %+v", got)
	}
}

func TestDeadlockWaitAge(t *testing.T) {
	now := time.Now()
	leases := []Lease{{Resource: "db", HolderSession: "a", CreatedAt: now.Add(-time.Hour)}}
	event := CoordinationEvent{Session: "b", Holder: "a", Resource: "db", Outcome: "claim-blocked", At: now}
	old := event
	old.At = now.Add(-longWait)
	scan := func(events ...CoordinationEvent) []Stuck {
		return detectStuck(now, leases, nil, nil, pendingEvents(events), nil)
	}
	if got := scan(event); len(got) != 0 {
		t.Fatalf("old lease created a long wait: %+v", got)
	}
	if got := scan(event, old); len(got) != 1 || got[0].Kind != "long_wait" || got[0].Since != old.At || len(got[0].recipients()) != 0 {
		t.Fatalf("retry reset wait: %+v", got)
	}
	ended := event
	ended.Outcome = "waited"
	if got := scan(event, ended, old); len(got) != 0 {
		t.Fatalf("resolved wait leaked: %+v", got)
	}
	other := event
	other.Holder = "c"
	if got := scan(event, other, old); len(got) != 0 {
		t.Fatalf("old holder leaked: %+v", got)
	}
	leases[0].CreatedAt = now
	if got := scan(event, old); len(got) != 0 {
		t.Fatalf("new hold inherited wait: %+v", got)
	}
}
