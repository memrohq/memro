// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"encoding/json"
	"testing"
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
