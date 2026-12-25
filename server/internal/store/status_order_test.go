// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/testdb"
)

func stamped(state string, at int64) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"v":1,"state":%q,"machine":"studio","event_at_ms":%d}`, state, at))
}

func TestStaleStatus(t *testing.T) {
	now := time.UnixMilli(1_000_000)
	for _, tc := range []struct {
		name              string
		current, incoming string
		want              bool
	}{
		{"older", string(stamped("idle", 200)), string(stamped("working", 199)), true},
		{"older stop", string(stamped("working", 200)), string(stamped("idle", 199)), true},
		{"newer", string(stamped("finished", 200)), string(stamped("working", 201)), false},
		{"same instant, turn ended", string(stamped("idle", 200)), string(stamped("working", 200)), true},
		{"same instant, still working", string(stamped("working", 200)), string(stamped("working", 200)), false},
		{"same instant, now idle", string(stamped("working", 200)), string(stamped("idle", 200)), false},
		{"another machine", `{"state":"idle","machine":"other","event_at_ms":200}`, string(stamped("working", 100)), false},
		{"unnamed machine", `{"state":"idle","event_at_ms":200}`, string(stamped("working", 100)), true},
		{"no recorded stamp", `{"state":"idle"}`, string(stamped("working", 100)), false},
		{"no new stamp", string(stamped("idle", 200)), `{"state":"working"}`, false},
		{"malformed stamp", string(stamped("idle", 200)), `{"state":"working","event_at_ms":"100"}`, false},
		{"nothing recorded", `{}`, string(stamped("working", 100)), false},
		{"clock slightly ahead", string(stamped("idle", 1_100_000)), string(stamped("working", 1_050_000)), true},
		{"clock was far ahead", string(stamped("idle", 9_000_000)), string(stamped("working", 1_000_000)), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := staleStatus(json.RawMessage(tc.current), json.RawMessage(tc.incoming), now); got != tc.want {
				t.Fatalf("staleStatus = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestClaimAgentStatusKeepsTheNewestStatus(t *testing.T) {
	s := New(testdb.Pool(t))
	ctx := t.Context()
	const agent, session, resource = "agent", "codex:session", "agents/codex:session"
	base := time.Now().Add(-time.Minute).UnixMilli()
	type card struct{ State, Intent string }
	claim := func(t *testing.T, scope, state string, at int64) *ClaimResult {
		t.Helper()
		got, err := s.ClaimAgentStatus(ctx, scope, resource, agent, session, state, stamped(state, base+at), time.Minute, nil)
		if err != nil || !got.Granted {
			t.Fatalf("claim %s: %+v, %v", state, got, err)
		}
		return got
	}
	cards := func(t *testing.T, scope string) []card {
		t.Helper()
		leases, err := s.RecentAgentLeases(ctx, scope)
		if err != nil {
			t.Fatal(err)
		}
		out := []card{}
		for _, l := range leases {
			var status statusStamp
			_ = json.Unmarshal(l.Status, &status)
			out = append(out, card{status.State, l.Intent})
		}
		return out
	}
	want := func(t *testing.T, scope, state string) {
		t.Helper()
		if got := cards(t, scope); len(got) != 1 || got[0] != (card{state, state}) {
			t.Fatalf("cards = %+v, want one %s", got, state)
		}
	}
	newScope := func() string { return CoordinationScopeKey(uuid.New(), nil, "") }

	t.Run("a late tool changes neither status, label nor expiry", func(t *testing.T) {
		scope := newScope()
		idle := claim(t, scope, "idle", 10)
		late := claim(t, scope, "working", 9)
		if !late.Ignored || late.LeaseID == nil || *late.LeaseID != *idle.LeaseID || !late.ExpiresAt.Equal(*idle.ExpiresAt) {
			t.Fatalf("late claim = %+v, first = %+v", late, idle)
		}
		want(t, scope, "idle")
		if got := claim(t, scope, "working", 11); got.Ignored {
			t.Fatal("a new turn was ignored")
		}
		want(t, scope, "working")
	})

	t.Run("a late tool can't revive a released or expired session, a resume can", func(t *testing.T) {
		for _, end := range []string{"released", "expired"} {
			scope := newScope()
			claim(t, scope, "finished", 10)
			if end == "released" {
				if err := s.ReleaseLease(ctx, scope, agent, session, nil, resource, "completed"); err != nil {
					t.Fatal(err)
				}
			} else if _, err := s.Pool.Exec(ctx, `UPDATE coordination_leases SET expires_at=NOW()-INTERVAL '1 second' WHERE scope_key=$1`, scope); err != nil {
				t.Fatal(err)
			}
			if got := claim(t, scope, "working", 9); !got.Ignored || got.LeaseID != nil {
				t.Fatalf("%s: late claim = %+v", end, got)
			}
			want(t, scope, "finished")
			if got := claim(t, scope, "working", 11); got.Ignored || got.LeaseID == nil {
				t.Fatalf("%s: resumed claim = %+v", end, got)
			}
			if got := cards(t, scope); len(got) != 2 {
				t.Fatalf("%s: cards after resume = %+v", end, got)
			}
		}
	})

	t.Run("a claim without a status keeps the recorded one", func(t *testing.T) {
		scope := newScope()
		claim(t, scope, "idle", 10)
		if _, err := s.ClaimLease(ctx, scope, resource, agent, session, "", time.Minute); err != nil {
			t.Fatal(err)
		}
		want(t, scope, "idle")
	})

	t.Run("concurrent hooks always end on the newest event", func(t *testing.T) {
		scope := newScope()
		const last = 24
		var wg sync.WaitGroup
		errs := make(chan error, last)
		for at := int64(1); at <= last; at++ {
			state := "working"
			if at == last {
				state = "idle"
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, err := s.ClaimAgentStatus(ctx, scope, resource, agent, session, state, stamped(state, base+at), time.Minute, nil)
				errs <- err
			}()
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			if err != nil {
				t.Fatal(err)
			}
		}
		want(t, scope, "idle")
	})
}
