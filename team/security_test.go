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
	g.revoke("ada")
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
		raw, _ := json.Marshal(operation{"release", "src", 1})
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
