// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"encoding/json"
	"testing"
	"time"
)

func TestInboxConflictIdentity(t *testing.T) {
	query := func(conflicts string) []InboxItem {
		t.Helper()
		return InboxItems([]Lease{{Resource: "agents/codex:a", Status: json.RawMessage(`{"state":"working","state_since":"2026-12-01T12:00:00Z","repo":"shop","conflicts":[` + conflicts + `]}`)}})
	}
	const left = `{"with":"codex:b","files":[{"path":"cart.go","lines":"2-3"},{"path":"price.go","lines":"9"}]}`
	const reordered = `{"with":"codex:b","files":[{"path":"price.go","lines":"9"},{"path":"cart.go","lines":"2-3"}]}`
	const right = `{"with":"codex:c","files":[{"path":"cart.go","lines":"2-3"}]}`
	const changed = `{"with":"codex:c","files":[{"path":"cart.go","lines":"4-5"}]}`
	items := query(left + "," + right)
	if len(items) != 2 || items[0].ID == items[1].ID {
		t.Fatalf("multiple conflicts shared one ID: %+v", items)
	}
	if items[0].Repo != "shop" || items[0].OtherSession != "codex:b" || items[0].Detail != "codex:b: cart.go:2-3, price.go:9" {
		t.Fatalf("missing project or overlap detail: %+v", items[0])
	}
	if again := query(right + "," + reordered + "," + left); len(again) != 2 || again[0].ID != items[1].ID || again[1].ID != items[0].ID {
		t.Fatalf("changed order or repeat altered the set: %+v", again)
	}
	if next := query(changed); len(next) != 1 || next[0].ID == items[1].ID {
		t.Fatalf("changed line range reused ID: %+v", next)
	}
}

func TestInboxOptionalConflictMetadataKeepsApproval(t *testing.T) {
	items := InboxItems([]Lease{{Resource: "agents/codex:a", Status: json.RawMessage(`{
		"state":"waiting_for_you","state_since":"2026-12-01T12:00:00Z","repo":{"id":1},
		"request_id":"pending","action_digest":"digest","approval":{"tool":"Bash","summary":"check"},
		"conflicts":[{"with":"codex:b","since":42,"files":[{"path":"cart.go","lines":[2,3]}]}]
	}`)}})
	if len(items) != 2 || items[0].ID != "codex:a|approval|pending" || items[0].Repo != "" ||
		items[1].Detail != "codex:b: cart.go" || items[1].Since != "2026-12-01T12:00:00Z" {
		t.Fatalf("unexpected inbox for legacy metadata: %+v", items)
	}
}

func TestInboxUsesLatestLiveAgentCard(t *testing.T) {
	now := time.Now()
	wait := json.RawMessage(`{"state":"waiting_for_you","machine":"Laptop","run_id":"r1","session_id":"s","agent_id":"a","generation":"g1","attempt_id":"try-2","request_id":"req","action_digest":"digest","approval":{"tool":"Bash","summary":"npm test"}}`)
	direct := Lease{Resource: "agents/s", HeartbeatAt: now.Add(-time.Second), Status: wait}
	sync := Presence{Resource: "agents/s", Session: "s", Machine: "runner-1", UpdatedAt: now, Status: wait}
	file := sync
	file.Resource = "shop/cart"
	wrong := sync
	wrong.Session = "another"
	items := InboxFromBoard("scope", []Lease{direct}, []Presence{sync, file, wrong})
	if len(items) != 1 || items[0].Machine != "Laptop" || items[0].Kind != "approval" {
		t.Fatalf("expected one live prompt, got %+v", items)
	}
	var run map[string]string
	if err := json.Unmarshal(items[0].Remote, &run); err != nil || run["machine_id"] != "runner-1" || run["attempt_id"] != "try-2" || run["session_id"] != "s" {
		t.Fatalf("incomplete remote target: %s", items[0].Remote)
	}
	sync.Status = json.RawMessage(`{"state":"working"}`)
	if got := InboxFromBoard("scope", []Lease{direct}, []Presence{sync}); len(got) != 0 {
		t.Fatalf("older approval resurfaced: %+v", got)
	}
	sync.Status = wait
	direct.Status = json.RawMessage(`{"state":"finished"}`)
	direct.HeartbeatAt = now.Add(time.Second)
	if got := InboxFromBoard("scope", []Lease{direct}, []Presence{sync}); len(got) != 0 {
		t.Fatalf("older sync resurfaced: %+v", got)
	}
}

func TestSyncedInboxCommandIdentity(t *testing.T) {
	for _, tc := range []struct {
		name, field string
		value       any
		wantTarget  bool
	}{
		{"optional attempt omitted", "attempt_id", nil, true},
		{"missing run", "run_id", nil, false},
		{"empty generation", "generation", "", false},
		{"legacy numeric generation", "generation", 3, false},
		{"missing agent", "agent_id", nil, false},
		{"different session", "session_id", "other", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status := map[string]any{"state": "waiting_for_you", "request_id": "request", "action_digest": "digest",
				"session_id": "s", "agent_id": "a", "run_id": "r", "generation": "g", "attempt_id": "attempt",
				"approval": map[string]string{"tool": "Bash", "summary": "go test"}}
			if tc.value == nil {
				delete(status, tc.field)
			} else {
				status[tc.field] = tc.value
			}
			raw, err := json.Marshal(status)
			if err != nil {
				t.Fatal(err)
			}
			items := InboxFromBoard("scope", nil, []Presence{{Machine: "runner", Resource: "agents/s", Session: "s", Status: raw}})
			if len(items) != 1 || items[0].Kind != "approval" || items[0].Machine != "runner" || items[0].Detail != "go test" {
				t.Fatalf("lost visible prompt: %+v", items)
			}
			if (len(items[0].Remote) > 0) != tc.wantTarget {
				t.Fatalf("unexpected command target: %s", items[0].Remote)
			}
			if tc.wantTarget {
				var target map[string]string
				if err := json.Unmarshal(items[0].Remote, &target); err != nil {
					t.Fatal(err)
				}
				if _, present := target["attempt_id"]; present || target["machine_id"] != "runner" || target["generation"] != "g" {
					t.Fatalf("wrong target: %v", target)
				}
			}
		})
	}
}

func TestInboxNewestStatusWinsRegardlessOfInputOrder(t *testing.T) {
	at := time.Unix(1710000000, 0)
	old := Presence{Machine: "old", Session: "s", Resource: "agents/s", UpdatedAt: at,
		Status: json.RawMessage(`{"state":"waiting_for_you","question":"Stale question?"}`)}
	for _, state := range []string{"working", "idle", "finished", "stopped", "crashed"} {
		t.Run(state, func(t *testing.T) {
			current := old
			current.Machine = "new"
			current.UpdatedAt = at.Add(time.Second)
			current.Status = json.RawMessage(`{"state":"` + state + `"}`)
			for _, rows := range [][]Presence{{old, current}, {current, old}} {
				if got := InboxFromBoard("scope", nil, rows); len(got) != 0 {
					t.Fatalf("stale item: %+v", got)
				}
			}
		})
	}
}

func TestInboxMixedMachinesPreserveOrderAndActions(t *testing.T) {
	leases := []Lease{{Resource: "agents/b", Status: json.RawMessage(`{"state":"waiting_for_you","question":"Later?","state_since":"2026-12-01T12:00:00Z"}`)}}
	rows := []Presence{
		{Machine: "office", Session: "a", Resource: "agents/a", Status: json.RawMessage(`{"state":"waiting_for_you","question":"Earlier?","state_since":"2026-12-01T11:00:00Z","results":{"tests":{"ok":false,"command":"go test"}}}`)},
		{Machine: "laptop", Session: "c", Resource: "agents/c", Status: json.RawMessage(`{"state":"waiting_for_you","state_since":"2026-12-01T13:00:00Z","request_id":"q","action_digest":"d","approval":{"summary":"npm test"}}`)},
		{Machine: "office", Session: "d", Resource: "agents/d", Status: json.RawMessage(`{"state":"waiting_for_you","waiting_reason":"conflict","conflicts":[{"with":"a","files":[{"path":"cart.go"}]}]}`)},
		{Machine: "office", Session: "z", Resource: "agents/z", Status: json.RawMessage(`{"state":"finished","results":{"tests":{"ok":false,"command":"old failure"}}}`)},
	}
	got := InboxFromBoard("scope", leases, rows)
	want := []string{"approval:c", "question:a", "question:b", "conflict:d", "tests_failed:a"}
	if len(got) != len(want) {
		t.Fatalf("unexpected inbox: %+v", got)
	}
	for i, item := range got {
		if item.Kind+":"+item.Session != want[i] {
			t.Fatalf("item %d = %+v, want %s", i, item, want[i])
		}
		if item.Kind != "approval" && (len(item.Remote) > 0 || item.Approval != nil) {
			t.Fatalf("non-approval exposed controls: %+v", item)
		}
	}
}
