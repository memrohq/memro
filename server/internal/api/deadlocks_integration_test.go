// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/api"
	"github.com/memrohq/memro/server/internal/store"
)

func TestDeadlockBoard(t *testing.T) {
	for _, tc := range []struct {
		name     string
		sessions []string
		kind     string
	}{
		{"two parties", []string{"alice", "bob"}, "wait_cycle"},
		{"three parties", []string{"alice", "bob", "carol"}, "wait_cycle"},
		{"long wait without cycle", []string{"alice", "bob"}, "long_wait"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newAgent(t)
			scope := store.CoordinationScopeKey(uuid.Nil, nil, a.id)
			e := setup(t, func(d *api.Deps) { d.Stuck = api.StuckConfig{Interval: 15 * time.Second, Scope: scope} })
			e.register(a)
			post := func(route, session, resource string) []byte {
				t.Helper()
				code, data := e.do(&a, "v2", "POST", "/coordination/"+route, j(map[string]any{"session_id": session, "resource": resource}), nil)
				e.must(200, code, data, route)
				return data
			}
			claim := func(session, resource string, want bool) {
				t.Helper()
				var result claimResponse
				if err := json.Unmarshal(post("claim", session, resource), &result); err != nil || result.Granted != want {
					t.Fatalf("claim %s by %s: %+v, %v", resource, session, result, err)
				}
			}
			board := func() []store.Stuck {
				t.Helper()
				code, data := e.do(&a, "v2", "GET", "/coordination/board", nil, nil)
				e.must(200, code, data, "board")
				var result struct {
					Stuck []store.Stuck `json:"stuck"`
				}
				if err := json.Unmarshal(data, &result); err != nil {
					t.Fatal(err)
				}
				return result.Stuck
			}
			for _, session := range tc.sessions {
				claim(session, "repo/"+session, true)
			}
			for i, session := range tc.sessions {
				claim(session, "repo/"+tc.sessions[(i+1)%len(tc.sessions)], false)
				if tc.kind == "long_wait" {
					break
				}
			}
			if tc.kind == "long_wait" {
				if got := board(); len(got) != 0 {
					t.Fatalf("premature notice: %+v", got)
				}
				// Keep the real lease and event live. Age both in the fixture
				// so that the original refusal follows the acquisition.
				for _, q := range []string{
					"UPDATE coordination_leases SET created_at=NOW()-interval '110 seconds' WHERE scope_key=$1",
					"UPDATE coordination_events SET created_at=NOW()-interval '80 seconds' WHERE scope_key=$1 AND outcome='claim-blocked'",
				} {
					if _, err := e.st.Pool.Exec(t.Context(), q, scope); err != nil {
						t.Fatal(err)
					}
				}
				claim("alice", "repo/bob", false)
			}
			for range 2 {
				got := board()
				if len(got) != 1 || got[0].Kind != tc.kind || !got[0].NeedsHuman || !slices.Equal(got[0].Sessions, tc.sessions) {
					t.Fatalf("board: %+v", got)
				}
				for _, s := range tc.sessions {
					if !strings.Contains(got[0].WaitingReason, s) {
						t.Fatalf("missing %s in %q", s, got[0].WaitingReason)
					}
				}
			}
			for _, s := range tc.sessions {
				post("release", s, "repo/"+s)
			}
			if got := board(); len(got) != 0 {
				t.Fatalf("wait survived release: %+v", got)
			}
		})
	}
}
