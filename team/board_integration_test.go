// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"crypto/tls"
	"encoding/json"
	"io"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func boardFixture(t *testing.T, c coordinator) (*gateway, tls.Certificate) {
	t.Helper()
	g, cert, _ := fixture(t, c)
	p := loginPlan(t)
	p.People["lee"] = "reviewer"
	p.People["viv"] = "viewer"
	g.mu.Lock()
	g.board = newBoard(p)
	g.mu.Unlock()
	return g, cert
}

func addDevice(t *testing.T, g *gateway, cert tls.Certificate, person, name string) *client {
	t.Helper()
	d, err := identity("")
	if err != nil {
		t.Fatal(err)
	}
	code, err := g.inviteAs(name, fingerprint(d.Certificate[0]), person)
	if err != nil {
		t.Fatal(err)
	}
	c, err := connect(g.addr, g.project, d, invitation(g.addr, g.project, cert, code))
	if err != nil {
		t.Fatal(err)
	}
	return c
}
func action(t *testing.T, c *client, text, expected string) reply {
	t.Helper()
	op, ok := parseTicket(strings.Fields(text))
	if !ok {
		t.Fatal("invalid command", text)
	}
	out, err := c.request(op)
	if err != nil || out.Result != expected {
		t.Fatalf("%s: got %q (%v), want %q", text, out.Result, err, expected)
	}
	return out
}

func TestTicketsNode(t *testing.T)  { exerciseTickets(t, engine(t, false)) }
func TestTicketsBlood(t *testing.T) { exerciseTickets(t, engine(t, true)) }
func exerciseTickets(t *testing.T, c coordinator) {
	g, cert := boardFixture(t, c)
	file := filepath.Join(t.TempDir(), "login.json")
	if err := writeNew(file, func(w io.Writer) error { return json.NewEncoder(w).Encode(g.board.Plan) }); err != nil {
		t.Fatal(err)
	}
	board, release, err := openBoard(file, g.project)
	if err != nil {
		t.Fatal(err)
	}
	g.mu.Lock()
	g.board = board
	g.mu.Unlock()
	people := map[string]*client{}
	for _, name := range []string{"ada", "ben", "cam", "dan", "eve", "lee", "viv"} {
		people[name] = addDevice(t, g, cert, name, name+"-laptop")
	}
	other := addDevice(t, g, cert, "ada", "ada-desktop")
	if _, err := g.setLocked(true); err != nil {
		t.Fatal(err)
	}
	action(t, people["dan"], "start endpoint 1", "not ready on this device")
	action(t, people["eve"], "start journey 1", "not ready on this device")
	action(t, people["viv"], "start form 1", "not assigned")
	action(t, people["ben"], "start form 1", "not assigned")
	action(t, people["ada"], "assign form 1 ben", "assignment denied")
	want(t, people["ben"], "claim", "web/login", "use ticket commands")
	// Two independently paired machines owned by the same worker race at v1.
	a, b := people["ada"], other
	ch := make(chan reply, 1)
	op := operation{Action: "start", Path: "form", Revision: 1}
	go func() { out, _ := a.request(op); ch <- out }()
	rb, err := b.request(op)
	if err != nil {
		t.Fatal(err)
	}
	ra := <-ch
	if rb.Result == "granted" {
		a, b = b, a
		ra, rb = rb, ra
	}
	if ra.Result != "granted" || ra.Revision != 2 || ra.Claims[0].Path != "web/login" || rb.Result != "stale revision" {
		t.Fatalf("race: %+v %+v", ra, rb)
	}
	if rows := want(t, people["viv"], "active", "", "active").Claims; len(rows) != 1 || rows[0].Path != "web/login" {
		t.Fatal(rows)
	}
	action(t, b, "submit form 2 test-1", "no live assignment")
	action(t, a, "renew form v2", "granted")
	if view := action(t, people["eve"], "board", "board").View; !strings.Contains(view, "Waiting on form (@ada, working), endpoint (@dan, blocked)") {
		t.Fatal("missing live dependencies for the journey")
	}
	action(t, a, "submit form 2 bad", "expected pr-, test- or commit- reference")
	action(t, a, "submit form 2 test-form", "updated")
	if len(want(t, b, "active", "", "active").Claims) != 0 {
		t.Fatal("review held a file")
	}
	action(t, a, "approve form 3", "review denied")
	action(t, people["viv"], "approve form 3", "review denied")
	action(t, people["lee"], "changes form 3", "updated")
	action(t, people["lee"], "approve form 3", "stale revision")
	action(t, b, "start form 4", "granted")
	action(t, b, "submit form 5 pr-22", "updated")
	action(t, people["lee"], "approve form 3", "stale revision")
	action(t, people["lee"], "approve form 6", "updated")
	for i, item := range []struct{ person, id string }{{"ben", "password"}, {"cam", "session"}, {"dan", "endpoint"}, {"eve", "journey"}} {
		actor := people[item.person]
		action(t, actor, "start "+item.id+" 1", "granted")
		action(t, actor, "submit "+item.id+" 2 test-green", "updated")
		if i < 2 {
			action(t, people["dan"], "start endpoint 1", "not ready on this device")
		}
		action(t, people["lee"], "approve "+item.id+" 3", "updated")
	}
	for _, tab := range []string{"board", "coverage", "network", "activity"} {
		got := action(t, people["viv"], tab, tab).View
		if !strings.Contains(got, "5/5 approved") || strings.Contains(got, a.ticket) || strings.Contains(got, "team:") {
			t.Fatal("bad view", tab)
		}
		if tab == "activity" && !strings.Contains(got, "lee / lee-laptop  approve journey") {
			t.Fatal("missing review event")
		}
	}
	// Simulate the next foreground host reading only durable state. No session
	// or permission to edit can be reconstructed from this checkpoint.
	g.mu.Lock()
	g.closed = true
	g.mu.Unlock()
	release()
	resumed, close, err := openBoard(file, g.project)
	if err != nil {
		t.Fatal(err)
	}
	defer close()
	fresh := gateway{project: g.project, board: resumed, now: time.Now}
	if len(resumed.running) != 0 || !strings.Contains(fresh.view("network"), "0 paired, 0 invited") ||
		!strings.Contains(fresh.view("coverage"), "5/5 approved") || resumed.Rows["form"].Evidence != "pr-22" ||
		!strings.Contains(fresh.view("activity"), "approve journey") {
		t.Fatal("lost reviewed work or restored membership")
	}
}

func TestBoardMembershipAndOutage(t *testing.T) {
	g, cert := boardFixture(t, coordinator{})
	if _, err := g.inviteAs("device", secret(), "outsider"); err == nil {
		t.Fatal("unknown person")
	}
	if _, err := g.invite("device", secret()); err == nil {
		t.Fatal("legacy invite on a board")
	}
	a := addDevice(t, g, cert, "ada", "mac")
	if _, err := a.request(operation{Action: "start", Path: "form", Revision: 1}); err == nil {
		t.Fatal("granted during outage")
	}
	b := addDevice(t, g, cert, "viv", "phone")
	if got := action(t, b, "board", "board").View; !strings.Contains(got, "form  v1") {
		t.Fatal(got)
	}
	if got, err := g.revoke("phone"); err != nil || got != "revoked" {
		t.Fatal(got, err)
	}
	if _, err := b.send("board", ""); err == nil {
		t.Fatal("revoked read")
	}
}

func TestRevocationAndExpiryDropWorkingState(t *testing.T) {
	g, cert := boardFixture(t, engine(t, false))
	a := addDevice(t, g, cert, "ada", "mac")
	action(t, a, "start form 1", "granted")
	if got, err := g.revoke("mac"); err != nil || got != "revoked" {
		t.Fatal("revoke failed")
	}
	b := addDevice(t, g, cert, "ada", "pc")
	action(t, b, "start form 2", "check prior work")
	action(t, b, "start form 2 checked", "granted")
	g.mu.Lock()
	g.now = func() time.Time { return time.Now().Add(61 * time.Second) }
	g.mu.Unlock()
	action(t, b, "submit form 3 test-late", "no live assignment")
	action(t, b, "renew form 3", "not ready on this device")
	action(t, b, "start form 3", "check prior work")
}

func TestSuspensionCoversAllDevicesAndPendingInvites(t *testing.T) {
	g, cert := boardFixture(t, coordinator{})
	a := addDevice(t, g, cert, "ada", "desk")
	b := addDevice(t, g, cert, "ada", "phone")
	ben := addDevice(t, g, cert, "ben", "pc")
	d, err := identity("")
	if err != nil {
		t.Fatal(err)
	}
	fp := fingerprint(d.Certificate[0])
	code, err := g.inviteAs("laptop", fp, "ada")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = g.membership("ada", true); err != nil {
		t.Fatal(err)
	}
	for _, c := range []*client{a, b} {
		if _, err := c.send("board", ""); err == nil {
			t.Fatal("suspended device read the board")
		}
	}
	if _, err := g.inviteAs("laptop", fp, "ada"); err == nil {
		t.Fatal("invited suspended member")
	}
	if !strings.Contains(action(t, ben, "network", "network").View, "ada / worker (suspended)") {
		t.Fatal("missing suspension")
	}
	if _, err = g.membership("ada", false); err != nil {
		t.Fatal(err)
	}
	if _, err := connect(g.addr, g.project, d, invitation(g.addr, g.project, cert, code)); err == nil {
		t.Fatal("pending invitation revived")
	}
	addDevice(t, g, cert, "ada", "desk")
}

func TestPausedClaimAndFailedCheckpoint(t *testing.T) {
	g, cert := boardFixture(t, engine(t, false))
	a := addDevice(t, g, cert, "ada", "mac")
	action(t, a, "start form 1", "granted")
	action(t, a, "pause form 2", "updated")
	if len(want(t, a, "active", "", "active").Claims) != 0 {
		t.Fatal("pause did not release")
	}
	g.mu.Lock()
	g.board.persist = func(boardState) error { return unavailable }
	g.mu.Unlock()
	if _, err := a.request(operation{Action: "start", Revision: 3, Path: "form"}); err == nil {
		t.Fatal("acknowledged an unrecorded assignment")
	}
	rows, err := g.local.active()
	if err != nil || len(rows) != 0 {
		t.Fatal("claim remained active", rows, err)
	}
}

func TestPairCheckpointFailure(t *testing.T) {
	for _, tc := range []struct {
		name      string
		uncertain bool
	}{{"before_write", false}, {"unknown_commit", true}} {
		t.Run(tc.name, func(t *testing.T) {
			g, cert := boardFixture(t, coordinator{})
			d, err := identity("")
			if err != nil {
				t.Fatal(err)
			}
			fp := fingerprint(d.Certificate[0])
			code, err := g.inviteAs("device", fp, "ada")
			if err != nil {
				t.Fatal(err)
			}
			pair := func() error {
				_, err := connect(g.addr, g.project, d, invitation(g.addr, g.project, cert, code))
				return err
			}
			path := filepath.Join(t.TempDir(), "state")
			g.mu.Lock()
			m := g.members[fp]
			oldTicket, oldUntil := m.ticket, m.until
			g.board.persist = func(s boardState) error {
				if tc.uncertain {
					if err := saveState(path, s); err != nil {
						return err
					}
					return unavailable
				}
				return saveState(filepath.Join(path, "missing", "state"), s)
			}
			g.mu.Unlock()
			if err := pair(); err == nil || (err == pairNotSaved) == tc.uncertain {
				t.Fatal("incorrect retry advice after checkpoint failure", err)
			}
			g.mu.Lock()
			unchanged := !m.paired && m.ticket == oldTicket && m.until.Equal(oldUntil) && len(g.board.History) == 1 && g.board.History[0].Action == "invite"
			failed := g.board.failed
			g.board.persist = func(s boardState) error { return saveState(path, s) }
			g.mu.Unlock()
			if !unchanged || failed != tc.uncertain {
				t.Fatalf("unchanged=%v, stopped=%v", unchanged, failed)
			}
			if tc.uncertain {
				if pair() == nil {
					t.Fatal("retried after ambiguous commit")
				}
				return
			}
			if err := pair(); err != nil {
				t.Fatal("retry after storage recovery", err)
			}
			if pair() == nil {
				t.Fatal("invitation reused")
			}
			var saved boardState
			if err := readJSON(path, &saved); err != nil || len(saved.History) != 2 || saved.History[1].Action != "paired" {
				t.Fatal("expected exactly one saved pairing", err)
			}
		})
	}
}
