// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Go overlay for the existing API test server. No target URL is accepted.
package api_test

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"testing"

	"github.com/memrohq/memro/server/internal/api"
)

func TestBloodSequences(t *testing.T) {
	file, err := os.Open(os.Getenv("MEMRO_SEQUENCE_FILE"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	e := setup(t, func(d *api.Deps) { d.Config.RateLimitMax = 20000 })
	_, owner := e.newTeam()
	routes := []string{"claim", "check", "heartbeat", "release", "handoff"}
	scan := bufio.NewScanner(file)
	seed := 0
	for scan.Scan() {
		seed++
		var row []int
		if err := json.Unmarshal(scan.Bytes(), &row); err != nil || len(row) != 16 || seed > 2048 {
			t.Fatalf("invalid sequence %d", seed)
		}
		resource := fmt.Sprintf("fixture/case-%04d.go", seed)
		var current string
		for i := 0; i < len(row); i += 2 {
			action, want := row[i], row[i+1]
			if action < 0 || action >= 2*len(routes) {
				t.Fatalf("bad action %d", action)
			}
			op := routes[action/2]
			session := []string{"codex:one", "codex:two"}[action%2]
			req := map[string]any{"resource": resource, "session_id": session}
			if op == "handoff" {
				req["summary"] = "synthetic handoff"
			}
			status, body := taskCall(e, owner.key, session, "POST", "/coordination/"+op, req)
			got := status
			if status == 200 {
				var res struct {
					Granted   *bool  `json:"granted"`
					Lease     string `json:"lease_id"`
					Decision  string `json:"decision"`
					Released  bool   `json:"released"`
					Renewed   bool   `json:"renewed"`
					HandedOff bool   `json:"handed_off"`
				}
				if err := json.Unmarshal(body, &res); err != nil {
					t.Fatal(err)
				}
				switch op {
				case "claim":
					if res.Granted != nil && !*res.Granted {
						got = 0
					}
					if res.Granted != nil && *res.Granted && res.Lease != "" && (current == "" || current == res.Lease) {
						current, got = res.Lease, 1
					}
				case "check":
					if res.Decision == "allow" {
						got = 1
					}
					if res.Decision == "block" {
						got = 0
					}
				case "heartbeat":
					if res.Renewed {
						got = 1
					}
				case "release":
					if res.Released {
						current, got = "", 1
					}
				case "handoff":
					if res.HandedOff {
						current, got = "", 1
					}
				}
			}
			if got != want || (want != 0 && want != 1 && want != 404 && want != 409) {
				t.Fatalf("seed %d step %d %s %s: got %d want %d, prefix %v", seed, i/2+1, session, op, got, want, row[:i+2])
			}
		}
	}
	if err := scan.Err(); err != nil {
		t.Fatal(err)
	}
	if seed != 2048 {
		t.Fatalf("incomplete corpus: got %d rows", seed)
	}
	t.Logf("%d sequences, %d HTTP calls", seed, seed*8)
}
