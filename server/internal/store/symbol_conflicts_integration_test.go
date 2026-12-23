// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"encoding/json"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/testdb"
)

func TestMain(m *testing.M) {
	os.Exit(testdb.Run(m, "store"))
}

func TestSymbolConflictsPostgres(t *testing.T) {
	for _, tc := range []struct {
		name, definition, use, repo string
		ended                       bool
		want                        string
	}{
		{"signature change and new caller", changeLogin, useLogin, "memro", false, "high"},
		{"rename and import", `{"name":"authenticate","previous_name":"login","changes":["renamed"],"file":"auth/login.ts"}`,
			`{"name":"login","kind":"import","defined_in":"auth/login.ts","file":"api/session.ts"}`, "memro", false, "high"},
		{"body only", `{"name":"login","file":"auth/login.ts","contract_changed":false}`, useLogin, "memro", false, ""},
		{"different repositories", changeLogin, useLogin, "other", false, ""},
		{"ended agent with lingering local presence", changeLogin, useLogin, "memro", true, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := New(testdb.Pool(t))
			ctx := t.Context()
			scope := CoordinationScopeKey(uuid.New(), nil, "")
			const session = "codex:provider"
			const resource = "agents/" + session
			claim, err := s.ClaimLease(ctx, scope, resource, "provider", session, "working", time.Minute)
			if err != nil || !claim.Granted {
				t.Fatalf("claim: %+v, %v", claim, err)
			}
			definition := symbolLease(session, "feature", tc.definition, "")
			if err := s.UpdateLeaseStatus(ctx, scope, "provider", session, resource, definition.Status); err != nil {
				t.Fatal(err)
			}

			// A second machine syncs via its local coordinator. A same-name
			// caller in another scope must never appear in this board.
			const caller = "claude-code:consumer"
			row := Presence{Session: caller, Resource: "agents/" + caller, Since: time.Now().Add(-time.Minute),
				Status: json.RawMessage(`{"v":1,"repo":"` + tc.repo + `","branch":"caller","state":"working","used_symbols":[` + tc.use + `]}`)}
			if err := s.ReplacePresence(ctx, scope, "mac", []Presence{row}); err != nil {
				t.Fatal(err)
			}
			unrelated := Presence{Session: "codex:unrelated", Resource: "agents/codex:unrelated",
				Status: symbolLease("codex:unrelated", "other", "", useLogin).Status}
			if err := s.ReplacePresence(ctx, CoordinationScopeKey(uuid.New(), nil, ""), "linux", []Presence{unrelated}); err != nil {
				t.Fatal(err)
			}
			if tc.ended {
				terminal := row
				terminal.Status = json.RawMessage(`{"v":1,"state":"finished"}`)
				if err := s.RecordAgentHistory(ctx, scope, "consumer", []Presence{terminal}); err != nil {
					t.Fatal(err)
				}
			}

			history, err := s.RecentAgentLeases(ctx, scope)
			if err != nil {
				t.Fatal(err)
			}
			active, _, err := s.ActiveCoordination(ctx, scope, "")
			if err != nil {
				t.Fatal(err)
			}
			presence, err := s.FreshPresence(ctx, scope, "")
			if err != nil {
				t.Fatal(err)
			}
			if len(active) != 1 || len(presence) != 1 {
				t.Fatalf("unexpected scoped inputs: %d leases, %d presences", len(active), len(presence))
			}
			got := SymbolConflicts(scope, active, presence, history)
			if tc.want == "" {
				if len(got) != 0 {
					t.Fatalf("unexpected match: %+v", got)
				}
				return
			}
			if len(got) != 1 || got[0].Severity != tc.want || got[0].ChangedBy != session ||
				got[0].UsedBy != caller || got[0].Symbol != "login" || got[0].DefinedIn != "auth/login.ts" {
				t.Fatalf("want %s login conflict, got %+v", tc.want, got)
			}
		})
	}
}
