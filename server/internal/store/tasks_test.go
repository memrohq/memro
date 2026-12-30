// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import "testing"

func TestTaskTransitionTable(t *testing.T) {
	legal := []struct{ from, to string }{
		{"queued", "ready"}, {"queued", "blocked"}, {"queued", "cancelled"},
		{"ready", "claimed"}, {"ready", "cancelled"},
		{"claimed", "running"}, {"claimed", "needs_attention"}, {"claimed", "failed"},
		{"running", "waiting_for_input"}, {"running", "review_required"}, {"running", "needs_attention"}, {"running", "failed"},
		{"waiting_for_input", "running"}, {"waiting_for_input", "needs_attention"},
		{"review_required", "changes_requested"}, {"review_required", "approved"},
		{"changes_requested", "running"}, {"changes_requested", "needs_attention"}, {"approved", "landing"},
		{"landing", "completed"}, {"landing", "failed"}, {"landing", "needs_attention"},
		{"blocked", "cancelled"}, {"failed", "cancelled"},
		{"needs_attention", "running"}, {"needs_attention", "waiting_for_input"}, {"needs_attention", "ready"}, {"needs_attention", "cancelled"},
	}
	for _, tt := range legal {
		t.Run(tt.from+"_to_"+tt.to, func(t *testing.T) {
			if !legalTaskTransition(tt.from, tt.to) {
				t.Fatalf("%s -> %s should be legal", tt.from, tt.to)
			}
		})
	}
	illegal := []struct{ from, to string }{
		{"queued", "claimed"}, {"ready", "running"}, {"claimed", "review_required"},
		{"running", "approved"}, {"waiting_for_input", "review_required"}, {"review_required", "landing"},
		{"changes_requested", "approved"}, {"approved", "completed"}, {"landing", "approved"},
		{"completed", "failed"}, {"completed", "cancelled"}, {"needs_attention", "claimed"},
	}
	for _, tt := range illegal {
		t.Run(tt.from+"_not_to_"+tt.to, func(t *testing.T) {
			if legalTaskTransition(tt.from, tt.to) {
				t.Fatalf("%s -> %s should be illegal", tt.from, tt.to)
			}
		})
	}
}
