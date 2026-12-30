// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

// Claim modes (ADR 0047): exclusive (the default) stays one holder; shared
// allows many but not alongside exclusive; advisory never blocks and is told
// who else is there.

import (
	"encoding/json"
	"fmt"
	"sync"
	"testing"
)

type modeClaim struct {
	Granted       bool   `json:"granted"`
	HolderSession string `json:"holder_session"`
	HolderMode    string `json:"holder_mode"`
	Holders       []struct {
		Session string `json:"session"`
		Mode    string `json:"mode"`
	} `json:"holders"`
}

func TestClaimModes(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	claim := func(session, resource, mode string) modeClaim {
		t.Helper()
		req := map[string]any{"resource": resource, "session_id": session, "intent": session + " needs it"}
		if mode != "" {
			req["mode"] = mode
		}
		code, b := e.do(&a, "v2", "POST", "/coordination/claim", j(req), nil)
		e.must(200, code, b, session+" claims "+resource)
		var r modeClaim
		_ = json.Unmarshal(b, &r)
		return r
	}
	release := func(session, resource string) {
		t.Helper()
		code, b := e.do(&a, "v2", "POST", "/coordination/release", j(map[string]any{"resource": resource, "session_id": session}), nil)
		e.must(200, code, b, session+" releases "+resource)
	}

	// Shared: many holders; an exclusive claim waits for all of them.
	if !claim("codex:1", "service/api", "shared").Granted || !claim("claude:2", "service/api", "shared").Granted {
		t.Fatal("two shared holds are allowed")
	}
	if r := claim("cursor:3", "service/api", ""); r.Granted || r.HolderMode != "shared" {
		t.Fatalf("an exclusive claim is refused while it's shared, got %+v", r)
	}
	release("codex:1", "service/api")
	release("claude:2", "service/api")
	if !claim("cursor:3", "service/api", "exclusive").Granted {
		t.Fatal("once the shared holds are released, exclusive is granted")
	}

	// Exclusive: a shared claim waits; an advisory one is granted and told.
	if r := claim("codex:1", "service/api", "shared"); r.Granted || r.HolderSession != "cursor:3" {
		t.Fatalf("a shared claim is refused while it's held exclusively, got %+v", r)
	}
	r := claim("claude:2", "service/api", "advisory")
	if !r.Granted || len(r.Holders) != 1 || r.Holders[0].Mode != "exclusive" || r.Holders[0].Session != "cursor:3" {
		t.Fatalf("advisory is granted and names the exclusive holder, got %+v", r)
	}

	// Advisory never prevents an exclusive claim.
	claim("codex:1", "db/local", "advisory")
	if !claim("claude:2", "db/local", "exclusive").Granted {
		t.Fatal("an advisory hold doesn't block an exclusive claim")
	}

	// Default file claims behave as before.
	if !claim("codex:1", "shop/pay.go", "").Granted || claim("claude:2", "shop/pay.go", "").Granted {
		t.Fatal("plain claims stay exclusive")
	}
	code, b := e.do(&a, "v2", "POST", "/coordination/claim", j(map[string]any{"resource": "x", "mode": "loose"}), nil)
	e.must(400, code, b, "unknown mode")

	// The board shows holds with their mode.
	code, b = e.do(&a, "v2", "GET", "/coordination/active", nil, nil)
	e.must(200, code, b, "board")
	var board struct {
		Intents []struct {
			Resource string `json:"resource"`
			Mode     string `json:"mode"`
		} `json:"intents"`
	}
	_ = json.Unmarshal(b, &board)
	found := false
	for _, i := range board.Intents {
		found = found || (i.Resource == "service/api" && i.Mode == "advisory")
	}
	if !found {
		t.Fatalf("the board lists the advisory hold with its mode: %s", b)
	}
}

// Racing shared and exclusive claims on one resource never leaves both held.
func TestSharedAndExclusiveClaimsCantBothWinARace(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	for round := 0; round < 5; round++ {
		resource := fmt.Sprintf("db/race-%d", round)
		var wg sync.WaitGroup
		var mu sync.Mutex
		won := map[string]int{}
		for i := 0; i < 20; i++ {
			mode := "shared"
			if i%2 == 0 {
				mode = "exclusive"
			}
			wg.Add(1)
			go func(i int, mode string) {
				defer wg.Done()
				code, b := e.do(&a, "v2", "POST", "/coordination/claim", j(map[string]any{
					"resource": resource, "session_id": fmt.Sprintf("agent:%d", i), "mode": mode}), nil)
				var r struct{ Granted bool }
				_ = json.Unmarshal(b, &r)
				if code == 200 && r.Granted {
					mu.Lock()
					won[mode]++
					mu.Unlock()
				}
			}(i, mode)
		}
		wg.Wait()
		if won["exclusive"] > 1 || (won["exclusive"] == 1 && won["shared"] > 0) {
			t.Fatalf("round %d: %d exclusive and %d shared claims both won", round, won["exclusive"], won["shared"])
		}
		if won["exclusive"]+won["shared"] == 0 {
			t.Fatalf("round %d: nobody got it", round)
		}
	}
}
