// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestConcurrentTeamsNode(t *testing.T)  { exerciseTeams(t, engine(t, false)) }
func TestConcurrentTeamsBlood(t *testing.T) { exerciseTeams(t, engine(t, true)) }

// One client per device. Start the requests together and collect every result
// before asserting, so failures cannot strand a sender or leak into the next wave.
func teamWave(t *testing.T, clients []*client, action string, paths []string) []reply {
	t.Helper()
	replies := make([]reply, len(clients))
	errs := make([]error, len(clients))
	elapsed := make([]time.Duration, len(clients))
	start := make(chan struct{})
	var ready, done sync.WaitGroup
	for i, c := range clients {
		ready.Add(1)
		done.Add(1)
		go func() {
			defer done.Done()
			ready.Done()
			<-start
			at := time.Now()
			replies[i], errs[i] = c.send(action, paths[i])
			elapsed[i] = time.Since(at)
		}()
	}
	ready.Wait()
	close(start)
	done.Wait()
	slices.Sort(elapsed)
	median := (elapsed[(len(elapsed)-1)/2] + elapsed[len(elapsed)/2]) / 2
	t.Logf("%s requests=%d median=%v max=%v (loopback including TLS)", action, len(clients), median, elapsed[len(elapsed)-1])
	for i, err := range errs {
		if err != nil {
			t.Fatalf("device %d %s %s: %v", i, action, paths[i], err)
		}
	}
	return replies
}

func exerciseTeams(t *testing.T, local coordinator) {
	for _, n := range []int{5, 10, 16} {
		t.Run(fmt.Sprintf("%d-devices", n), func(t *testing.T) {
			g, cert, _ := fixture(t, local)
			clients := make([]*client, n)
			names := make([]string, n)
			paths := make([]string, n)
			for i := range clients {
				names[i] = fmt.Sprintf("device-%02d", i)
				clients[i] = enroll(t, g, cert, names[i])
				paths[i] = fmt.Sprintf("src/worker-%d/login.ts", i)
			}
			if n == 16 {
				if _, err := g.invite("overflow", secret()); err == nil {
					t.Fatal("accepted a seventeenth device")
				}
			}
			// Siblings (including worker-1 and worker-10) can proceed independently.
			for i, r := range teamWave(t, clients, "claim", paths) {
				if r.Result != "granted" || len(r.Claims) != 1 || r.Claims[0].Member != names[i] || r.Claims[0].Path != paths[i] {
					t.Fatalf("independent claim %d: %+v", i, r)
				}
			}
			if got := len(want(t, clients[0], "active", "", "active").Claims); got != n {
				t.Fatalf("active=%d want %d", got, n)
			}
			for i, r := range teamWave(t, clients, "release", paths) {
				if r.Result != "released" {
					t.Fatalf("release %d: %+v", i, r)
				}
			}
			// Every pair conflicts, regardless of which request arrives first.
			for i := range paths {
				paths[i] = []string{"auth", "auth/session", "auth/session/verify.ts"}[i%3]
			}
			winner := -1
			for i, r := range teamWave(t, clients, "claim", paths) {
				switch r.Result {
				case "granted":
					if winner != -1 {
						t.Fatalf("simultaneous owners %d and %d", winner, i)
					}
					winner = i
				case "blocked":
				default:
					t.Fatalf("unexpected outcome %d: %+v", i, r)
				}
			}
			if winner == -1 {
				t.Fatal("no progress on a free path")
			}
			next := (winner + 1) % n
			rows := want(t, clients[next], "active", "", "active").Claims
			if len(rows) != 1 || rows[0].Member != names[winner] || rows[0].Path != paths[winner] {
				t.Fatalf("winner %d, active %+v", winner, rows)
			}
			want(t, clients[next], "release", paths[winner], "not owned")
			want(t, clients[winner], "check", paths[winner], "held")
			if got, err := g.revoke(names[winner]); err != nil || got != "revoked" {
				t.Fatal(got)
			}
			want(t, clients[next], "claim", paths[winner], "granted")
			if _, err := clients[winner].send("release", paths[winner]); err == nil {
				t.Fatal("revoked device could still act")
			}
			want(t, clients[next], "check", paths[winner], "held")
			want(t, clients[next], "release", paths[winner], "released")
			if rows, err := local.active(); err != nil || len(rows) != 0 {
				t.Fatalf("coordinator did not drain: %+v, %v", rows, err)
			}
			t.Logf("independent grants=%d/%d, overlapping grants=1/%d, blocked=%d/%d, stale releases accepted=0/1", n, n, n, n-1, n-1)
		})
	}
}
