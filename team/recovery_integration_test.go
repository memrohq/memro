// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
)

// Drop the reply only after the real TLS request reached the host and the
// host returned success. An unrelated transport failure cannot satisfy this test.
type lostSubmitReply struct {
	http.RoundTripper
	receipts int
}

func (l *lostSubmitReply) RoundTrip(req *http.Request) (*http.Response, error) {
	res, err := l.RoundTripper.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var receipt reply
	if res.StatusCode == 200 && json.NewDecoder(res.Body).Decode(&receipt) == nil && receipt.Result == "updated" && receipt.Revision == 3 {
		l.receipts++
	}
	return nil, io.ErrUnexpectedEOF
}

func TestTicketRecoveryNode(t *testing.T)  { exerciseTicketRecovery(t, engine(t, false)) }
func TestTicketRecoveryBlood(t *testing.T) { exerciseTicketRecovery(t, engine(t, true)) }

func exerciseTicketRecovery(t *testing.T, c coordinator) {
	file := filepath.Join(t.TempDir(), "login.json")
	p := loginPlan(t)
	p.People["lee"] = "reviewer"
	if err := writeNew(file, func(w io.Writer) error { return json.NewEncoder(w).Encode(p) }); err != nil {
		t.Fatal(err)
	}
	// A new host reads the checkpoint but inherits no credentials or grants.
	start := func() (*gateway, map[string]*client, func()) {
		t.Helper()
		host, cert, srv := fixture(t, c)
		b, closeBoard, err := openBoard(file, host.project)
		if err != nil {
			t.Fatal(err)
		}
		host.mu.Lock()
		host.board = b
		host.mu.Unlock()
		people := map[string]*client{}
		for _, owner := range []string{"ada", "ben", "cam", "dan", "eve", "lee"} {
			people[owner] = addDevice(t, host, cert, owner, owner+"-first")
			if owner != "eve" && owner != "lee" {
				people[owner+"2"] = addDevice(t, host, cert, owner, owner+"-second")
			}
		}
		if _, err := host.setLocked(true); err != nil {
			t.Fatal(err)
		}
		return host, people, func() { srv.Close(); closeBoard() }
	}
	g, people, stop := start()
	action(t, people["ada"], "start form 1", "granted")
	action(t, people["ben"], "start password 1", "granted")
	action(t, people["cam"], "start session 1", "granted")
	action(t, people["dan"], "start endpoint 1", "not ready on this device")
	action(t, people["eve"], "start journey 1", "not ready on this device")
	if got, err := g.revoke("cam-first"); err != nil || got != "revoked" {
		t.Fatal(got, err)
	}
	action(t, people["cam2"], "start session 2", "check prior work")
	action(t, people["cam2"], "start session 2 checked", "granted")
	if _, err := people["cam"].request(operation{Action: "submit", Path: "session", Revision: 3, Ref: "test-late"}); err == nil {
		t.Fatal("revoked worker submitted replacement's work")
	}
	action(t, people["cam2"], "submit session 3 test-session", "updated")
	action(t, people["lee"], "approve session 4", "updated")
	action(t, people["ben2"], "submit password 2 test-unowned", "no live assignment")
	action(t, people["ben"], "submit password 2 test-password", "updated")

	action(t, people["lee"], "changes password 3", "updated")
	action(t, people["ben"], "start password 4", "granted")

	form := people["ada"]
	lost := &lostSubmitReply{RoundTripper: form.http.Transport}
	form.http.Transport = lost
	if _, err := form.request(operation{Action: "submit", Path: "form", Revision: 2, Ref: "test-form"}); err == nil || lost.receipts != 1 {
		t.Fatalf("expected one lost receipt, got %d (%v)", lost.receipts, err)
	}
	stop()
	restarted, fresh, shutdown := start()
	defer shutdown()
	if rows := want(t, fresh["lee"], "active", "", "active").Claims; len(rows) != 0 {
		t.Fatal("new members inherited old grants", rows)
	}
	action(t, fresh["ada2"], "submit form 2 test-replay", "stale revision")
	action(t, fresh["dan2"], "start endpoint 1", "not ready on this device")
	action(t, fresh["lee"], "approve form 3", "updated")
	// The old host disappeared mid-correction. Its claim still blocks,
	// but a new pairing (even with the same alias) cannot inherit it.
	action(t, fresh["ben"], "submit password 5 test-old", "no live assignment")
	warn := action(t, fresh["ben"], "start password 5", "check prior work")
	if len(warn.Claims) != 0 || !strings.Contains(warn.View, "ben-first") || !strings.Contains(warn.View, "start password v5 checked") {
		t.Fatalf("missing recovery instructions or unexpected grant: %+v", warn)
	}
	action(t, fresh["ben"], "start password 5 checked", "blocked")
	action(t, fresh["ben2"], "start password 5 checked", "blocked")
	old, err := c.active()
	if err != nil || len(old) != 1 || old[0].Resource != "shop/server/password" {
		t.Fatal("expected only the interrupted password claim", err)
	}
	// End just this fixture's lease using its exact ID instead of sleeping for TTL.
	if err := c.release(old[0].Resource, old[0].Session, old[0].ID); err != nil {
		t.Fatal(err)
	}
	action(t, fresh["ben2"], "start password 5", "check prior work")
	if rows, err := c.active(); err != nil || len(rows) != 0 {
		t.Fatal("unchecked start acquired a claim", rows, err)
	}
	action(t, fresh["ben2"], "start password 5 checked", "granted")
	action(t, fresh["ben"], "start password 5 checked", "stale revision")
	action(t, fresh["ben2"], "submit password 6 test-fixed", "updated")
	action(t, fresh["lee"], "approve password 3", "stale revision")
	action(t, fresh["dan"], "start endpoint 1", "not ready on this device")
	action(t, fresh["lee"], "approve password 7", "updated")
	action(t, fresh["dan2"], "start endpoint 1", "granted")
	action(t, fresh["dan2"], "submit endpoint 2 test-api", "updated")
	action(t, fresh["eve"], "start journey 1", "not ready on this device")
	action(t, fresh["lee"], "approve endpoint 3", "updated")
	action(t, fresh["eve"], "start journey 1", "granted")
	action(t, fresh["eve"], "submit journey 2 test-browser", "updated")
	action(t, fresh["lee"], "approve journey 3", "updated")
	if view := action(t, fresh["lee"], "coverage", "coverage").View; !strings.Contains(view, "5/5 approved") {
		t.Fatal(view)
	}
	restarted.mu.Lock()
	defer restarted.mu.Unlock()
	submits := 0
	for _, e := range restarted.board.History {
		if e.Action == "submit" && e.Task == "form" {
			submits++
		}
	}
	if submits != 1 || restarted.board.Rows["form"].Evidence != "test-form" || restarted.board.Rows["password"].Evidence != "test-fixed" {
		t.Fatal("lost or repeated evidence")
	}
}
