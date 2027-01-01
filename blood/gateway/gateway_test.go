// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
)

type memoryKeys map[string]string

func (memoryKeys) lockIdentity() (func(), error) { return func() {}, nil }
func (k memoryKeys) get(n string) (string, error) {
	if k == nil {
		return "", unavailable
	}
	v, ok := k[n]
	if !ok {
		return "", keyring.ErrNotFound
	}
	return v, nil
}
func (k memoryKeys) set(n, s string) error { k[n] = s; return nil }
func newID(t *testing.T) tls.Certificate {
	t.Helper()
	id, e := identity(memoryKeys{})
	if e != nil {
		t.Fatal(e)
	}
	return id
}
func fixture(t *testing.T) *authority {
	t.Helper()
	db, e := openJournal(filepath.Join(t.TempDir(), "journal"), "demo")
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { db.Close() })
	a, e := newAuthority("demo", db)
	if e != nil {
		t.Fatal(e)
	}
	return a
}
func pair(t *testing.T, a *authority, id tls.Certificate) string {
	t.Helper()
	code, e := a.invite(id.Leaf, pin(id.Leaf))
	if e != nil {
		t.Fatal(e)
	}
	r, e := a.execute(id.Leaf, request{Action: "pair", Project: a.project, Code: code})
	if e != nil {
		t.Fatal(e)
	}
	return r.Enrollment
}
func TestOptInKeyStoreAndConfirmation(t *testing.T) {
	keys := memoryKeys{}
	for _, args := range [][]string{nil, {"start"}, {"enable"}, {"enable", "en0", "192.168.0.2:9876", "demo", "--share-notes"}, {"pair", "192.168.0.2:9876", "demo", "bad"}} {
		if command(context.Background(), args, keys, nil, false) == nil || len(keys) > 0 {
			t.Fatal("implicit activation or non-terminal confirmation")
		}
	}
	if _, e := identity(memoryKeys(nil)); e == nil {
		t.Fatal("missing key store accepted")
	}
	id, e := identity(keys)
	if e != nil {
		t.Fatal(e)
	}
	again, e := identity(keys)
	if e != nil || !again.Leaf.Equal(id.Leaf) {
		t.Fatal("identity changed")
	}
	cert, e := readPublic(public(id.Leaf))
	if e != nil || !cert.Equal(id.Leaf) {
		t.Fatal("public identity")
	}
	fp := pin(cert)
	if confirm(bufio.NewScanner(strings.NewReader("yes\n")), fp) || !confirm(bufio.NewScanner(strings.NewReader(fp+"\n")), fp) {
		t.Fatal("fingerprint comparison")
	}
	keys["device"] = "broken"
	if _, e = identity(keys); e == nil || keys["device"] != "broken" {
		t.Fatal("replaced damaged identity")
	}
}

func TestInterfaceSelection(t *testing.T) {
	for _, address := range []string{"0.0.0.0:8000", "[::]:8000", "8.8.8.8:8000", "[2001:db8::1]:8000", "localhost:8000", "127.0.0.1:8000", "10.0.0.1:0", "10.0.0.1:47817", "[::ffff:10.0.0.1]:8000"} {
		if _, e := privateEndpoint(address); e == nil {
			t.Fatal(address)
		}
	}
	for _, address := range []string{"10.0.0.2:9000", "172.16.0.2:9000", "192.168.2.3:9000", "[fd00::2]:9000"} {
		ap, e := privateEndpoint(address)
		if e != nil {
			t.Fatal(e)
		}
		seen := false
		if l, e := bind("chosen", address, func(n string, ip netip.Addr) bool { seen = n == "chosen" && ip == ap.Addr(); return false }, net.ListenTCP); e == nil || l != nil || !seen {
			t.Fatal("fallback bind")
		}
	}
}

func TestInvitationDeadlineAttemptsAndRace(t *testing.T) {
	a := fixture(t)
	id := newID(t)
	now := time.Unix(1, 0)
	a.now = func() time.Time { return now }
	if _, err := a.invite(id.Leaf, "no"); err == nil {
		t.Fatal("unconfirmed")
	}
	issue := func() request {
		v, e := a.invite(id.Leaf, pin(id.Leaf))
		if e != nil {
			t.Fatal(e)
		}
		return request{Action: "pair", Project: "demo", Code: v}
	}
	expired := issue()
	now = now.Add(10 * time.Minute)
	if _, e := a.execute(id.Leaf, expired); e == nil {
		t.Fatal("expired")
	}
	q := issue()
	bad := q
	bad.Code = "wrong"
	for range 5 {
		if _, e := a.execute(id.Leaf, bad); e == nil {
			t.Fatal("wrong code")
		}
	}
	if _, e := a.execute(id.Leaf, q); e == nil {
		t.Fatal("attempt limit")
	}
	q = issue()
	now = now.Add(10*time.Minute - time.Second)
	var wins atomic.Int32
	var group sync.WaitGroup
	for range 8 {
		group.Add(1)
		go func() {
			defer group.Done()
			if _, e := a.execute(id.Leaf, q); e == nil {
				wins.Add(1)
			}
		}()
	}
	group.Wait()
	if wins.Load() != 1 {
		t.Fatal(wins.Load())
	}
}

type running struct {
	addr    string
	stop    context.CancelFunc
	done    chan error
	host    tls.Certificate
	present atomic.Bool
}

func testListener(listen func(string, string) (net.Listener, error)) (net.Listener, error) {
	for range 20 {
		ln, err := listen("tcp4", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		if ln.Addr().(*net.TCPAddr).Port != 47817 {
			return ln, nil
		}
		if err := ln.Close(); err != nil {
			return nil, err
		}
	}
	return nil, errors.New("could not allocate a non-reserved test port")
}

type fakeListener struct {
	net.Listener
	port   int
	closed bool
}

func (l *fakeListener) Addr() net.Addr { return &net.TCPAddr{Port: l.port} }
func (l *fakeListener) Close() error   { l.closed = true; return nil }

func TestListenerRetriesReservedPort(t *testing.T) {
	first, second := &fakeListener{port: 47817}, &fakeListener{port: 49152}
	calls := 0
	ln, err := testListener(func(network, addr string) (net.Listener, error) {
		calls++
		if network != "tcp4" || addr != "127.0.0.1:0" {
			t.Fatal("expected ephemeral loopback")
		}
		if calls == 1 {
			return first, nil
		}
		if !first.closed {
			t.Fatal("reserved listener still open")
		}
		return second, nil
	})
	if err != nil || calls != 2 || ln != second || second.closed {
		t.Fatalf("retry failed: %v", err)
	}
}

func serveTest(t *testing.T, a *authority) *running {
	t.Helper()
	ln, e := testListener(net.Listen)
	if e != nil {
		t.Fatal(e)
	}
	ctx, cancel := context.WithCancel(context.Background())
	r := &running{addr: ln.Addr().String(), stop: cancel, done: make(chan error, 1), host: newID(t)}
	r.present.Store(true)
	go func() { r.done <- a.serve(ctx, ln, r.host, r.present.Load, 10*time.Millisecond); close(r.done) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-r.done:
		case <-time.After(3 * time.Second):
			t.Error("shutdown timed out")
		}
	})
	return r
}
func TestMutualTLSAndPinnedPairing(t *testing.T) {
	a := fixture(t)
	r := serveTest(t, a)
	id := newID(t)
	stranger := newID(t)
	code, e := a.invite(id.Leaf, pin(id.Leaf))
	if e != nil {
		t.Fatal(e)
	}
	q := request{Action: "pair", Project: "demo", Code: code}
	if _, e = remote(stranger, r.host.Leaf, r.addr, q); e == nil {
		t.Fatal("uninvited")
	}
	if _, e = remote(id, stranger.Leaf, r.addr, q); e == nil {
		t.Fatal("wrong host")
	}
	cfg := clientTLS(id, r.host.Leaf)
	cfg.Certificates = nil
	if post(direct(cfg), "https://"+r.addr+"/v1/op", q, &response{}) == nil {
		t.Fatal("anonymous")
	}
	cfg = clientTLS(id, r.host.Leaf)
	cfg.MinVersion = tls.VersionTLS12
	cfg.MaxVersion = tls.VersionTLS12
	if post(direct(cfg), "https://"+r.addr+"/v1/op", q, &response{}) == nil {
		t.Fatal("TLS downgrade")
	}
	paired, e := remote(id, r.host.Leaf, r.addr, q)
	if e != nil || paired.Enrollment == "" {
		t.Fatal(e)
	}
	if _, e = remote(id, r.host.Leaf, r.addr, q); e == nil {
		t.Fatal("reused invite")
	}
	q = request{Action: "changes", Project: "demo", Enrollment: paired.Enrollment}
	if _, e = remote(id, r.host.Leaf, r.addr, q); e != nil {
		t.Fatal(e)
	}
	edit := request{Action: "edit", Project: "demo", Enrollment: paired.Enrollment, Note: "decision", Text: "synthetic", Operation: "first"}
	if reply, err := remote(id, r.host.Leaf, r.addr, edit); err != nil || reply.Revision != 1 {
		t.Fatal("edit", err)
	}
	if reply, err := remote(id, r.host.Leaf, r.addr, q); err != nil || len(reply.Changes) != 1 || reply.Changes[0].Text != "synthetic" {
		t.Fatal("read", err)
	}
	q.Project = "other"
	if _, e = remote(id, r.host.Leaf, r.addr, q); e == nil {
		t.Fatal("wrong project")
	}
	q.Project = "demo"
	if post(direct(clientTLS(id, r.host.Leaf)), "https://"+r.addr+"/health", q, &response{}) == nil {
		t.Fatal("forwarded route")
	}
	conn, e := tls.Dial("tcp", r.addr, clientTLS(id, r.host.Leaf))
	if e != nil {
		t.Fatal(e)
	}
	defer conn.Close()
	if conn.ConnectionState().Version != tls.VersionTLS13 {
		t.Fatal("wrong version")
	}
	a.revoke(pin(id.Leaf))
	assertClosed(t, conn)
	if _, e = remote(id, r.host.Leaf, r.addr, q); e == nil {
		t.Fatal("revoked")
	}
	pair(t, a, id)
	if _, e = remote(id, r.host.Leaf, r.addr, q); e == nil {
		t.Fatal("stale enrollment")
	}
}
func assertClosed(t *testing.T, c net.Conn) {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(2 * time.Second))
	var buf [1]byte
	_, e := c.Read(buf[:])
	var ne net.Error
	if e == nil || (errors.As(e, &ne) && ne.Timeout()) {
		t.Fatal("connection remains open")
	}
}
func TestCloseOnDisableExitAndInterfaceLoss(t *testing.T) {
	for _, action := range []string{"disable", "exit", "interface"} {
		t.Run(action, func(t *testing.T) {
			a := fixture(t)
			r := serveTest(t, a)
			id := newID(t)
			pair(t, a, id)
			c, e := tls.Dial("tcp", r.addr, clientTLS(id, r.host.Leaf))
			if e != nil {
				t.Fatal(e)
			}
			defer c.Close()
			switch action {
			case "interface":
				r.present.Store(false)
			case "disable":
				a.console(bufio.NewScanner(strings.NewReader("disable\n")), r.stop)
			case "exit":
				a.console(bufio.NewScanner(strings.NewReader("")), r.stop)
			}
			select {
			case e := <-r.done:
				if (e != nil) != (action == "interface") {
					t.Fatal(e)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("listener still up")
			}
			assertClosed(t, c)
			if socket, e := net.DialTimeout("tcp", r.addr, time.Second); e == nil {
				socket.Close()
				t.Fatal("listener still reachable")
			}
		})
	}
}

func TestBindUsesOnlySelectedAddress(t *testing.T) {
	want := netip.MustParseAddrPort("192.168.1.20:9443")
	calls := 0
	present := func(name string, ip netip.Addr) bool { return name == "lan0" && ip == want.Addr() }
	listen := func(network string, addr *net.TCPAddr) (*net.TCPListener, error) {
		calls++
		if network != "tcp" || addr.AddrPort() != want {
			t.Fatal("address changed")
		}
		return nil, unavailable
	}
	if _, err := bind("lan0", want.String(), present, listen); !errors.Is(err, unavailable) || calls != 1 {
		t.Fatal("silent fallback")
	}
	if _, err := bind("lan1", want.String(), present, listen); err == nil || calls != 1 {
		t.Fatal("wrong interface")
	}
}

func TestClientConsentPrecedesAnyRequest(t *testing.T) {
	keys := memoryKeys{}
	local, err := identity(keys)
	if err != nil {
		t.Fatal(err)
	}
	host := newID(t)
	addr := "192.168.0.1:9443"
	args := []string{"pair", addr, "demo", public(host.Leaf)}
	if !errors.Is(command(context.Background(), args, keys, bufio.NewScanner(strings.NewReader(pin(local.Leaf)+"\n")), true), denied) {
		t.Fatal("host mismatch")
	}
	for _, tc := range []struct {
		op      string
		enabled bool
		input   string
	}{
		{"share", false, "share"}, {"share", true, "no"}, {"changes", true, "share"},
	} {
		config, _ := json.Marshal(enrollment{public(host.Leaf), "enrolled", tc.enabled})
		keys["peer-"+addr+"-demo"] = string(config)
		in := bufio.NewScanner(strings.NewReader(`{"Action":"edit","Note":"n","Text":"synthetic","Operation":"x"}` + "\n" + tc.input + "\n"))
		args := []string{tc.op, addr, "demo"}
		if tc.op == "changes" {
			args = append(args, "not-a-cursor")
		}
		if !errors.Is(command(context.Background(), args, keys, in, true), denied) {
			t.Fatal("missing consent check")
		}
	}
}

func TestPersonalJournalOptIn(t *testing.T) {
	for _, args := range [][]string{{"enable", "en0", "192.168.0.2:9876", "demo"}, {"enable", "en0", "192.168.0.2:9876", "demo", "team"}, {"call", "192.168.0.2:9876", "demo"}} {
		keys := memoryKeys{}
		if command(context.Background(), args, keys, nil, true) == nil || len(keys) != 0 {
			t.Fatal("accepted unsupported mode")
		}
	}
	root := t.TempDir()
	for _, args := range [][2]string{{"", "demo"}, {"relative", "demo"}, {root, "../escape"}} {
		if _, e := openJournal(args[0], args[1]); e == nil {
			t.Fatal("unsafe journal path")
		}
	}
	if err := os.Symlink(t.TempDir(), filepath.Join(root, "link")); err == nil {
		if _, err := openJournal(filepath.Join(root, "link"), "demo"); err == nil {
			t.Fatal("followed linked directory")
		}
	}
}
