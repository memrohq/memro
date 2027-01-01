// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bytes"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func TestExplicitPrivateInterface(t *testing.T) {
	for _, bad := range []string{"", "0.0.0.0:9191", "127.0.0.1:9191", "[::]:9191", "[::ffff:10.0.0.1]:9191", "example.com:9191", "169.254.0.1:9191", "8.8.8.8:9191", "192.168.1.4:0", "192.168.1.4:443", "10.0.0.1:09000"} {
		if _, err := parseAddress(bad); err == nil {
			t.Fatal(bad)
		}
	}
	for _, ip := range []string{"192.168.1.8:9300", "172.18.2.102:9300", "10.0.0.12:9300"} {
		if _, err := parseAddress(ip); err != nil {
			t.Fatal(ip)
		}
	}
	for _, bad := range []string{"", "../file", "/etc", "a/./b", "a//b", "a/..", "x/", "x/.. ", "a%2Fb", "C:/file", "a\\b", "a/.GIT/config", "x\n", "x/🚀"} {
		if validPath(bad) {
			t.Fatal(bad)
		}
	}
}

func TestInvitationAndTicket(t *testing.T) {
	g, cert, _ := fixture(t, coordinator{})
	d, _ := identity("")
	other, _ := identity("")
	wrong, _ := identity("127.0.0.1")
	fp := fingerprint(d.Certificate[0])
	issue := func() string {
		code, err := g.invite("ada", fp)
		if err != nil {
			t.Fatal(err)
		}
		return code
	}
	code := issue()
	invitationFor := func(c tls.Certificate) string { return invitation(g.addr, g.project, c, code) }
	for _, bad := range []struct{ device, host tls.Certificate }{{other, cert}, {d, wrong}} {
		if _, err := connect(g.addr, g.project, bad.device, invitationFor(bad.host)); err == nil {
			t.Fatal("wrong identity")
		}
	}
	if _, err := connect(g.addr, "another", d, invitationFor(cert)); err == nil {
		t.Fatal("wrong project")
	}
	expire := func() { g.mu.Lock(); g.members[fp].until = time.Now().Add(-time.Second); g.mu.Unlock() }
	expire()
	if _, err := connect(g.addr, g.project, d, invitationFor(cert)); err == nil {
		t.Fatal("expired invitation")
	}
	code = issue()
	for n := 0; n < 3; n++ {
		if _, err := connect(g.addr, g.project, d, invitation(g.addr, g.project, cert, secret())); err == nil {
			t.Fatal("bad invite")
		}
	}
	if _, err := connect(g.addr, g.project, d, invitationFor(cert)); err == nil {
		t.Fatal("invitation attempts not limited")
	}
	code = issue()
	pair := func() *client {
		c, err := connect(g.addr, g.project, d, invitationFor(cert))
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	a := pair()
	if _, err := connect(g.addr, g.project, d, invitationFor(cert)); err == nil {
		t.Fatal("invitation reused")
	}
	b := enroll(t, g, cert, "ben")
	b.ticket = a.ticket
	if _, err := b.send("release", "file"); err == nil {
		t.Fatal("stolen ticket")
	}
	want(t, a, "release", "file", "not owned")
	a.seq--
	if _, err := a.send("release", "file"); err == nil {
		t.Fatal("sequence replayed")
	}
	if got, err := g.revoke("ada"); err != nil || got != "revoked" {
		t.Fatal(got, err)
	}
	code = issue()
	fresh := pair()
	if _, err := a.send("release", "file"); err == nil {
		t.Fatal("old ticket after rejoin")
	}
	expire()
	if _, err := fresh.send("release", "file"); err == nil {
		t.Fatal("expired ticket")
	}
}

func TestRequestBoundary(t *testing.T) {
	g, cert, _ := fixture(t, coordinator{})
	c := enroll(t, g, cert, "ada")
	for _, change := range []func(*http.Request){
		func(r *http.Request) { r.Host = "other.invalid" },
		func(r *http.Request) { r.Header.Set("Origin", "https://"+g.addr) },
		func(r *http.Request) { r.Header.Set("Origin", "") },
		func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") },
		func(r *http.Request) { r.Header.Add("Authorization", "Bearer "+c.ticket) },
		func(r *http.Request) { r.Header.Del("Authorization") },
		func(r *http.Request) { r.URL.Path = "/v1/another" },
		func(r *http.Request) { r.URL.Path = "/dashboard" },
		func(r *http.Request) { r.URL.Path = "/coordination/active" },
		func(r *http.Request) { r.URL.RawQuery = "token=anything" },
		func(r *http.Request) { r.Method = "GET" },
	} {
		raw, _ := json.Marshal(operation{Action: "release", Path: "src", Seq: 1})
		req, _ := http.NewRequest("POST", c.url, bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+c.ticket)
		req.Header.Set("Content-Type", "application/json")
		change(req)
		res, err := c.http.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != 403 {
			t.Fatal("accepted out-of-scope request", res.StatusCode)
		}
	}
	want(t, c, "release", "src", "not owned")
	if _, err := c.send("claim", "src"); err == nil {
		t.Fatal("granted during outage")
	}
}

func TestLocalProofPrecedesBearer(t *testing.T) {
	for _, body := range []string{`{"offline_only":true,"pid":1,"proof":"wrong"}`, `{"pid":1}`} {
		bad := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "" || r.URL.Path != "/health" {
				t.Error("sent authorization before proof")
			}
			w.Write([]byte(body))
		}))
		c := coordinator{strings.TrimPrefix(bad.URL, "http://"), secret(), 1}
		if c.addr == "127.0.0.1:47817" {
			bad.Close()
			t.Fatal("unexpected test port")
		}
		if _, err := c.active(); err == nil {
			t.Fatal("accepted unproven authority")
		}
		bad.Close()
	}
}

func TestSubnetAndShutdown(t *testing.T) {
	l := subnetListener{subnet: netip.MustParsePrefix("192.168.3.7/24")}
	if !l.admits(netip.MustParseAddr("192.168.3.99")) || l.admits(netip.MustParseAddr("192.168.4.3")) || l.admits(netip.MustParseAddr("8.8.8.8")) {
		t.Fatal("subnet policy")
	}
	g, cert, s := fixture(t, coordinator{})
	a := enroll(t, g, cert, "ada")
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := a.send("release", "file"); err == nil {
		t.Fatal("listener survived shutdown")
	}
}

func TestHostLocksFiveDeviceRoster(t *testing.T) {
	g, cert, _ := fixture(t, coordinator{})
	var paired []*client
	for _, name := range []string{"eve", "dan", "cam", "ben", "ada"} {
		paired = append(paired, enroll(t, g, cert, name))
	}

	pending, err := identity("")
	if err != nil {
		t.Fatal(err)
	}
	fp := fingerprint(pending.Certificate[0])
	code, err := g.invite("pending", fp)
	if err != nil {
		t.Fatal(err)
	}
	invite := invitation(g.addr, g.project, cert, code)
	if roster := g.roster(); !strings.Contains(roster, "pending  invited") || strings.Contains(roster, code) || strings.Contains(roster, fp) {
		t.Fatal("missing invitation or exposed device data")
	}
	if cancelled, err := g.setLocked(true); err != nil || cancelled != 1 {
		t.Fatalf("cancelled %d invitations", cancelled)
	}
	roster := g.roster()
	if !strings.Contains(roster, "locked, 5 paired, 0 invited") || strings.Contains(roster, "pending") ||
		strings.Index(roster, "ada  paired") < 0 || strings.Index(roster, "ada  paired") >= strings.Index(roster, "eve  paired") {
		t.Fatalf("unexpected locked roster: %s", roster)
	}
	for _, c := range paired {
		want(t, c, "release", "unowned", "not owned")
		if strings.Contains(roster, c.ticket) {
			t.Fatal("roster exposed a ticket")
		}
	}
	// Five more devices can reach the same listener. None is a member.
	for i := 0; i < 5; i++ {
		other, err := identity("")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := connect(g.addr, g.project, other, invite); err == nil {
			t.Fatal("an uninvited device joined")
		}
	}
	if _, err := g.invite("pending", fp); err == nil {
		t.Fatal("issued a new invitation while locked")
	}
	if _, err := connect(g.addr, g.project, pending, invite); err == nil {
		t.Fatal("pending invitation survived lock")
	}
	if got, err := g.revoke("eve"); err != nil || got != "revoked" || !strings.Contains(g.roster(), "locked, 4 paired") {
		t.Fatal("could not revoke while locked")
	}
	if _, err := paired[0].send("release", "unowned"); err == nil {
		t.Fatal("revoked device retained access")
	}
	if _, err := g.setLocked(false); err != nil {
		t.Fatal(err)
	}
	if _, err := connect(g.addr, g.project, pending, invite); err == nil {
		t.Fatal("unlock restored a cancelled invitation")
	}
	enroll(t, g, cert, "pending")
	if !strings.Contains(g.roster(), "invite-only, 5 paired") {
		t.Fatal("missing freshly approved device")
	}
}

func TestRosterOmitsExpiredDevices(t *testing.T) {
	now := time.Unix(100, 0)
	g := gateway{now: func() time.Time { return now }, members: map[string]*member{
		"a": {name: "old", paired: true, until: now},
		"b": {name: "late", until: now.Add(-time.Second)},
		"c": {name: "current", until: now.Add(time.Minute)},
	}}
	if got := g.roster(); got != "invite-only, 0 paired, 1 invited\ncurrent  invited  until 1970-01-01T00:02:40Z" {
		t.Fatalf("unexpected roster: %s", got)
	}
	first, err1 := g.setLocked(true)
	second, err2 := g.setLocked(true)
	if err1 != nil || err2 != nil || first != 1 || second != 0 {
		t.Fatal("count only live invitations once")
	}
}
