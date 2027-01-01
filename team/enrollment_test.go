// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestEnrollmentCheckpointFailure(t *testing.T) {
	for _, action := range []string{"lock", "unlock", "revoke"} {
		t.Run(action, func(t *testing.T) {
			b := newBoard(loginPlan(t))
			b.persist = func(boardState) error { return beforeReplace{errors.New("injected storage failure")} }
			m := &member{name: "desk", person: "ada", paired: action == "revoke", until: time.Now().Add(time.Minute)}
			g := &gateway{now: time.Now, board: b, locked: action == "unlock", members: map[string]*member{"device": m}}
			var output strings.Builder
			err := g.enrollmentCommand(&output, action, "desk")
			if output.Len() != 0 {
				t.Fatalf("reported success after failed checkpoint: %q", output.String())
			}
			if err == nil || !strings.Contains(err.Error(), "checkpoint") {
				t.Fatalf("%s returned without a checkpoint error", action)
			}
			if !b.failed || len(b.History) != 0 {
				t.Fatal("failed action must stop the host without appending history")
			}
			if action != "unlock" && len(g.members) != 0 {
				t.Fatal("failed save restored access")
			}
		})
	}
}

func TestEnrollmentReportsCommittedChanges(t *testing.T) {
	for _, board := range []*workboard{nil, newBoard(loginPlan(t))} {
		g := &gateway{board: board, now: time.Now, members: map[string]*member{
			"phone": {name: "phone", person: "ada", until: time.Now().Add(time.Minute)},
			"desk":  {name: "desk", person: "ada", paired: true, until: time.Now().Add(time.Minute)},
		}}
		for _, step := range []struct{ action, want string }{
			{"lock", "Cancelled invitations: 1\nlocked, 1 paired, 0 invited"},
			{"unlock", "invite-only, 1 paired, 0 invited"},
			{"revoke", "revoked\n"},
			{"revoke", "unknown member\n"},
		} {
			var out strings.Builder
			if err := g.enrollmentCommand(&out, step.action, "desk"); err != nil || !strings.HasPrefix(out.String(), step.want) {
				t.Fatalf("%s: %q, %v", step.action, out.String(), err)
			}
		}
	}
}

func TestFailedRevokeStillReleasesClaims(t *testing.T) {
	for _, tc := range []struct {
		name  string
		blood bool
	}{{"Node", false}, {"Blood", true}} {
		t.Run(tc.name, func(t *testing.T) {
			g, cert := boardFixture(t, engine(t, tc.blood))
			device := addDevice(t, g, cert, "ada", "desk")
			action(t, device, "start form 1", "granted")
			g.mu.Lock()
			g.board.persist = func(boardState) error { return errors.New("unknown commit") }
			g.mu.Unlock()
			var output strings.Builder
			if err := g.enrollmentCommand(&output, "revoke", "desk"); err == nil || output.Len() != 0 {
				t.Fatalf("expected failure, got %q, %v", output.String(), err)
			}
			g.mu.Lock()
			members := len(g.members)
			_, reserved := g.board.running["form"]
			g.mu.Unlock()
			if members != 0 || reserved {
				t.Fatalf("revoked device remained on board: members=%d reserved=%v", members, reserved)
			}
			if _, err := device.send("board", ""); err == nil {
				t.Fatal("access survived failed checkpoint")
			}
			if rows, err := g.local.active(); err != nil || len(rows) != 0 {
				t.Fatalf("revoked device retained claims: %v, %v", rows, err)
			}
		})
	}
}
