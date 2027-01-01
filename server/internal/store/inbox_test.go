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
