// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"fmt"
	"sync"
	"testing"
	"time"
)

// #380: a gateway reserves its estimate before forwarding, so concurrent
// gateways can't both spend the last of a cap; reports settle reservations.
func TestSpendReservationsHoldTheCap(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	call := func(method, path string, body map[string]any) (int, []byte) {
		return humanTaskCall(e, owner.session, team, method, path, body)
	}
	status, body := call("PUT", "/coordination/spend/limits", map[string]any{"kind": "org", "period": "day", "cap_usd": 1.0, "warning_percent": 80})
	e.must(200, status, body, "set org daily cap")
	reserve := func(id string, usd float64, ttl int) int {
		status, _ := call("POST", "/coordination/spend/reserve", map[string]any{"reservation_id": id, "run_id": "gw-1", "amount_usd": usd, "ttl_seconds": ttl})
		return status
	}
	today := func() float64 {
		_, body := call("GET", "/coordination/spend/today", nil)
		var out struct {
			TodayUSD float64 `json:"today_usd"`
		}
		_ = json.Unmarshal(body, &out)
		return out.TodayUSD
	}

	if s := reserve("r1", 0.6, 0); s != 200 {
		t.Fatalf("first reservation = %d", s)
	}
	if s := reserve("r2", 0.6, 0); s != 402 {
		t.Fatalf("a second reservation past the cap = %d, want 402", s)
	}
	if s := reserve("r1", 0.6, 0); s != 200 {
		t.Fatalf("retrying the same reservation = %d", s)
	}
	if got := today(); got != 0 {
		t.Fatalf("reservations counted as spend: %v", got)
	}

	status, body = call("POST", "/coordination/spend/report", map[string]any{"event_id": "e1", "reservation_id": "r1", "run_id": "gw-1", "amount_usd": 0.2})
	e.must(200, status, body, "settle r1 with the actual spend")
	if got := today(); got < 0.199 || got > 0.201 {
		t.Fatalf("today after settling = %v, want 0.2", got)
	}
	if s := reserve("r2", 0.6, 0); s != 200 {
		t.Fatalf("settling freed the difference, yet r2 = %d", s)
	}
	status, body = call("POST", "/coordination/spend/release", map[string]any{"reservation_id": "r2"})
	e.must(204, status, body, "release r2")

	// Two gateways at once: only one fits in the remaining 0.8.
	var wg sync.WaitGroup
	results := make([]int, 2)
	for i := range results {
		wg.Add(1)
		go func(i int) { defer wg.Done(); results[i] = reserve(fmt.Sprintf("race-%d", i), 0.5, 0) }(i)
	}
	wg.Wait()
	if !(results[0] == 200 && results[1] == 402 || results[0] == 402 && results[1] == 200) {
		t.Fatalf("concurrent reservations = %v, want exactly one 200 and one 402", results)
	}
	for i := range results {
		call("POST", "/coordination/spend/release", map[string]any{"reservation_id": fmt.Sprintf("race-%d", i)})
	}

	// A crashed gateway's reservation expires and stops counting.
	if s := reserve("crashed", 0.75, 1); s != 200 {
		t.Fatalf("short reservation = %d", s)
	}
	if s := reserve("after", 0.5, 0); s != 402 {
		t.Fatalf("live reservation should still count: %d", s)
	}
	time.Sleep(1200 * time.Millisecond)
	if s := reserve("after", 0.5, 0); s != 200 {
		t.Fatalf("an expired reservation still counted: %d", s)
	}
}
