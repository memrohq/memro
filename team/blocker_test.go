// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"encoding/json"
	"net"
	"testing"
	"time"
)

func TestBlockedPathNode(t *testing.T)  { exerciseBlockedPath(t, engine(t, false)) }
func TestBlockedPathBlood(t *testing.T) { exerciseBlockedPath(t, engine(t, true)) }

func exerciseBlockedPath(t *testing.T, local coordinator) {
	g, cert, _ := fixture(t, local)
	owner := enroll(t, g, cert, "ada")
	peer := enroll(t, g, cert, "ben")
	check := func(path string, expected *entry) {
		t.Helper()
		for _, op := range []string{"claim", "check"} {
			got := want(t, peer, op, path, "blocked")
			raw, err := json.Marshal(got)
			if err != nil {
				t.Fatal(err)
			}
			var decoded struct {
				Blocker *entry `json:"blocked_by"`
			}
			if err := json.Unmarshal(raw, &decoded); err != nil {
				t.Fatal(err)
			}
			if expected == nil {
				if string(raw) != `{"result":"blocked"}` {
					t.Fatalf("%s leaked private holder: %s", op, raw)
				}
				continue
			}
			if len(got.Claims) != 0 || decoded.Blocker == nil || *decoded.Blocker != *expected {
				t.Fatalf("%s %s did not return the public blocker without a grant: %s", op, path, raw)
			}
		}
	}
	var grant struct{ Granted bool }
	if local.call("claim", map[string]string{"resource": "shop/private", "session_id": "local", "intent": "private diagnostic"}, &grant) != nil || !grant.Granted {
		t.Fatal("host claim")
	}
	check("private/login", nil)
	for _, paths := range [][2]string{{"src", "src/login.ts"}, {"src/login.ts", "src"}, {"src/login.ts", "src/login.ts"}} {
		held := want(t, owner, "claim", paths[0], "granted").Claims[0]
		check(paths[1], &held)
		want(t, owner, "release", paths[0], "released")
		want(t, peer, "check", paths[1], "unclaimed")
	}
	// A matching session alone cannot make a local grant public. Mimic
	// replacement of the host-side lease without a fresh team grant.
	want(t, owner, "claim", "lib", "granted")
	g.mu.Lock()
	for _, m := range g.members {
		if m.name == "ada" {
			m.leases["shop/lib"] = "obsolete"
		}
	}
	g.mu.Unlock()
	check("lib", nil)
	if rows := want(t, peer, "active", "", "active").Claims; len(rows) != 0 {
		t.Fatal("untracked replacement was shared")
	}

	// Model one second between computing the requested TTL and the local
	// coordinator starting that TTL. The member has only 30 seconds left.
	now := time.Now().UTC().Add(-time.Second)
	end := now.Add(30 * time.Second)
	g.mu.Lock()
	g.now = func() time.Time { return now }
	for _, m := range g.members {
		if m.name == "ada" {
			m.until = end
		}
	}
	g.mu.Unlock()
	expected := entry{"docs", "ada", end}
	for _, op := range []string{"claim", "check"} {
		result := "held"
		if op == "claim" {
			result = "granted"
		}
		if got := want(t, owner, op, "docs", result).Claims[0]; got != expected {
			t.Errorf("%s reports %v, want member deadline %v", op, got.Until, end)
		}
	}
	if rows := want(t, peer, "active", "", "active").Claims; len(rows) != 1 || rows[0] != expected {
		t.Errorf("active disagrees with the member deadline: %v", rows)
	}
	check("docs", &expected)
	// Session expiry ends visible membership. The coordinator can still
	// block another grant until its own lease expires.
	g.mu.Lock()
	g.now = func() time.Time { return end }
	g.mu.Unlock()
	check("docs", nil)
	if rows := want(t, peer, "active", "", "active").Claims; len(rows) != 0 {
		t.Fatal("expired member still visible")
	}
}

func TestPublicClaimRequiresCurrentTeamLease(t *testing.T) {
	now := time.Unix(120, 0)
	m := &member{session: "a", name: "ada", until: now.Add(time.Minute), paired: true, leases: map[string]string{"shop/file": "1", "other/file": "1", "shop/../file": "1"}}
	g := gateway{project: "shop", now: func() time.Time { return now }, members: map[string]*member{"x": m}}
	row := lease{Resource: "shop/file", Session: "a", ID: "1", Expires: now.Add(time.Second)}
	if got := g.publicClaim(row); got == nil || *got != (entry{"file", "ada", row.Expires}) {
		t.Fatal("missing team lease")
	}
	for name, change := range map[string]func(*lease){
		"wrong project": func(x *lease) { x.Resource = "other/file" },
		"invalid path":  func(x *lease) { x.Resource = "shop/../file" },
		"wrong session": func(x *lease) { x.Session = "b" },
		"expired":       func(x *lease) { x.Expires = now },
		"released":      func(x *lease) { x.Released = "done" },
		"old lease":     func(x *lease) { x.ID = "2" },
	} {
		x := row
		change(&x)
		if g.publicClaim(x) != nil {
			t.Errorf("shared %s", name)
		}
	}
	m.paired = false
	if g.publicClaim(row) != nil {
		t.Fatal("unpaired device")
	}
	m.paired = true
	m.until = now
	if g.publicClaim(row) != nil {
		t.Fatal("expired device")
	}
}

func TestBlockerLookupHasShortDeadline(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	// Accept no requests. The connect can succeed but the proof never arrives.
	end := time.Now().Add(time.Minute)
	g := gateway{project: "shop", now: time.Now, local: coordinator{addr: listener.Addr().String()}, members: map[string]*member{
		"peer": {paired: true, session: "a", until: end, leases: map[string]string{"shop/file": "1"}},
	}}
	start := time.Now()
	if g.deniedBy("a", "shop/file", end) != nil {
		t.Fatal("named an unverified holder")
	}
	if time.Since(start) > time.Second {
		t.Fatal("optional details used the full coordinator timeout")
	}
}
