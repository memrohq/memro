// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"encoding/json"
	"os"
	"testing"
)

// TestSymbolConflictsBenchBridge lets bench/coordination/semantic.mjs run this
// matcher on symbols scanned from real branches. Without its environment
// variables it does nothing (CI fails on skipped tests, so it isn't skipped).
func TestSymbolConflictsBenchBridge(t *testing.T) {
	in, out := os.Getenv("MEMRO_SEMANTIC_IN"), os.Getenv("MEMRO_SEMANTIC_OUT")
	if in == "" || out == "" {
		return
	}
	raw, err := os.ReadFile(in)
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		ID     string                     `json:"id"`
		Agents map[string]json.RawMessage `json:"agents"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	results := make(map[string][]SymbolConflict, len(cases))
	for _, c := range cases {
		var leases []Lease
		for session, status := range c.Agents {
			leases = append(leases, Lease{ScopeKey: "user:bench", Resource: "agents/" + session, HolderSession: session, Status: status})
		}
		results[c.ID] = SymbolConflicts("user:bench", leases, nil, nil)
	}
	encoded, err := json.Marshal(results)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(out, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}
