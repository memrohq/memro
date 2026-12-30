// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/api"
	"github.com/memrohq/memro/server/internal/store"
)

func TestStuckBoardAndInbox(t *testing.T) {
	a := newAgent(t)
	scope := store.CoordinationScopeKey(uuid.Nil, nil, a.id)
	e := setup(t, func(d *api.Deps) {
		d.Stuck = api.StuckConfig{Interval: 15 * time.Second, Scope: scope}
	})
	e.register(a)
	request := func(method, path string, body any, out any) {
		t.Helper()
		var raw []byte
		if body != nil {
			raw = j(body)
		}
		code, b := e.do(&a, "v2", method, "/coordination/"+path, raw, nil)
		e.must(200, code, b, path)
		if out != nil {
			if err := json.Unmarshal(b, out); err != nil {
				t.Fatal(err)
			}
		}
	}
	claim := func(session, resource, mode string, probe, granted bool) {
		t.Helper()
		var got claimResponse
		request("POST", "claim", map[string]any{"session_id": session, "resource": resource, "mode": mode, "hook_probe": probe}, &got)
		if got.Granted != granted {
			t.Fatalf("%s claims %s = %+v", session, resource, got)
		}
	}
	board := func(want string) {
		t.Helper()
		var b struct {
			Stuck []store.Stuck `json:"stuck"`
		}
		request("GET", "board", nil, &b)
		if b.Stuck == nil || (want == "" && len(b.Stuck) != 0) || (want != "" && (len(b.Stuck) != 1 || b.Stuck[0].Kind != want)) {
			t.Fatalf("expected %q on board, got %+v", want, b.Stuck)
		}
	}
	claim("a", "repo/src", "exclusive", false, true)
	claim("b", "db", "shared", false, true)
	claim("b", "repo/src/file", "exclusive", false, false)
	claim("a", "db", "exclusive", true, false)
	board("") // advisory hook probe
	claim("a", "db", "exclusive", false, false)
	board("wait_cycle")
	claim("a", "db", "exclusive", false, false)
	board("wait_cycle")
	var active struct {
		Intents []struct {
			Session  string `json:"session_id"`
			Resource string `json:"resource"`
		} `json:"intents"`
	}
	request("GET", "active", nil, &active)
	count := map[string]int{}
	for _, i := range active.Intents {
		if i.Session == "memro-stuck" {
			count[i.Resource]++
		}
	}
	if count["inbox/a"] != 1 || count["inbox/b"] != 1 || len(count) != 2 {
		t.Fatalf("duplicate or missing notes: %v", count)
	}
	// No automatic release. Both explicit releases must still succeed.
	request("POST", "release", map[string]any{"session_id": "b", "resource": "db"}, nil)
	board("")
	request("POST", "release", map[string]any{"session_id": "a", "resource": "repo/src"}, nil)
	t.Setenv("MEMRO_STUCK_QUESTION_MINUTES", "10")
	request("POST", "claim", map[string]any{"resource": "agents/a", "session_id": "a", "status": map[string]any{
		"state": "waiting_for_you", "state_since": time.Now().Add(-11 * time.Minute), "waiting_reason": "approval",
	}}, nil)
	board("unanswered")
	board("unanswered")
	request("GET", "active", nil, &active)
	human := 0
	for _, i := range active.Intents {
		if i.Session == "memro-stuck" && i.Resource == "inbox/user" {
			human++
		}
	}
	if human != 1 {
		t.Fatalf("human notes = %d", human)
	}
	identity, err := e.st.GetIdentity(t.Context(), a.id)
	if err != nil || identity == nil || identity.UserID != nil {
		t.Fatalf("escalation must leave the agent unowned: %+v, %v", identity, err)
	}
}
