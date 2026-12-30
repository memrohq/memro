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
			definition := symbolLease(session, "feature", tc.definition, "")
			claim, err := s.ClaimAgentStatus(ctx, scope, resource, "provider", session, "working", definition.Status, time.Minute, nil)
			if err != nil || !claim.Granted {
				t.Fatalf("claim: %+v, %v", claim, err)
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

// A method name alone can refer to an unrelated receiver. Keep the board
// hint but don't consume the notification key before its file is known.
func TestUnresolvedSymbolNoticeCanEscalate(t *testing.T) {
	s := New(testdb.Pool(t))
	ctx := t.Context()
	scope := CoordinationScopeKey(uuid.New(), nil, "")
	const change = `{"name":"Query","kind":"method","file":"server/internal/db/rls.go","contract_changed":true}`
	notify := func(use, severity string, want bool) {
		t.Helper()
		a := symbolLease("codex:db", "rls", change, "")
		b := symbolLease("codex:tasks", "suggest", "", use)
		a.ScopeKey, b.ScopeKey = scope, scope
		conflicts := SymbolConflicts(scope, []Lease{a, b}, nil, nil)
		if len(conflicts) != 1 || conflicts[0].Severity != severity {
			t.Fatalf("board: %+v", conflicts)
		}
		sent, err := s.NotifySymbolConflict(ctx, scope, "fixture", conflicts[0], b.HolderSession)
		if err != nil || sent != want {
			t.Fatalf("%s: sent=%t want %t, err=%v", severity, sent, want, err)
		}
	}
	check := func(want int) {
		t.Helper()
		var inbox, events, keys int
		err := s.Pool.QueryRow(ctx, `SELECT
   (SELECT count(*) FROM coordination_intents WHERE scope_key=$1 AND resource LIKE 'inbox/%'),
   (SELECT count(*) FROM coordination_events WHERE scope_key=$1 AND outcome='symbol-conflict-notified'),
   (SELECT count(*) FROM coordination_conflict_notices WHERE scope_key=$1)`, scope).Scan(&inbox, &events, &keys)
		if err != nil || inbox != 2*want || events != want || keys != want {
			t.Fatalf("inbox=%d events=%d keys=%d, want %d pairs: %v", inbox, events, keys, want, err)
		}
	}
	notify(`{"name":"Query"}`, "low", false)
	check(0)
	const resolved = `{"name":"Query","file":"server/internal/db/rls.go"}`
	notify(resolved, "high", true)
	notify(resolved, "high", false)
	check(1)
}
