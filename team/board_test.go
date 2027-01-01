// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestOfflineCheckpointAndProjectIsolation(t *testing.T) {
	file := filepath.Join(t.TempDir(), "board.json")
	args := []string{"plan", "--project", "shop", "--goal", "Login", "--owners", "ada,ben,cam,dan,eve", "--out", file}
	if err := run(args); err != nil {
		t.Fatal(err)
	}
	if run(args) == nil {
		t.Fatal("overwrote plan")
	}
	if _, _, err := openBoard(file, "other"); err == nil {
		t.Fatal("wrong project")
	}
	b, close, err := openBoard(file, "shop")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := openBoard(file, "shop"); err == nil {
		t.Fatal("second writer")
	}
	g := gateway{project: "shop", now: time.Now, board: b}
	if r, err := g.boardCommand(nil, operation{Action: "assign", Path: "form", Revision: 1, Ref: "ben"}); err != nil || r.Revision != 2 {
		t.Fatal(r, err)
	}
	m := &member{name: "device", person: "ben", session: "private-session", until: g.now().Add(lifetime)}
	b.running["form"] = reservation{m, g.now().Add(time.Minute)}
	if err := g.record(m, "start", "form"); err != nil {
		t.Fatal(err)
	}
	close()
	raw, err := os.ReadFile(file + ".state")
	if err != nil || strings.Contains(string(raw), m.session) {
		t.Fatal("stored live credentials", err)
	}
	b2, release, err := openBoard(file, "shop")
	if err != nil {
		t.Fatal(err)
	}
	if len(b2.running) != 0 || len(b2.History) != 2 || b2.Rows["form"].Owner != "ben" || b2.Rows["form"].Revision != 2 {
		t.Fatal("bad resume")
	}
	release()
	if err := os.WriteFile(file+".state", []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := openBoard(file, "shop"); err == nil {
		t.Fatal("ignored corrupt state")
	}
}

func TestBoardStorageFailureStopsNewOperations(t *testing.T) {
	g := gateway{board: newBoard(loginPlan(t)), now: time.Now}
	calls := 0
	g.board.persist = func(boardState) error { calls++; return errors.New("disk full") }
	if _, err := g.boardCommand(nil, operation{Action: "assign", Path: "form", Revision: 1, Ref: "ben"}); err == nil {
		t.Fatal("reported success")
	}
	if _, err := g.boardCommand(nil, operation{Action: "board"}); err == nil {
		t.Fatal("exposed unconfirmed state")
	}
	if _, err := g.inviteAs("dev", secret(), "ben"); err == nil || calls != 1 {
		t.Fatal("still admitting members")
	}
}
func TestHostAssignAndHistoryLimit(t *testing.T) {
	g := gateway{board: newBoard(loginPlan(t)), now: time.Now}
	for _, role := range []string{"viewer", "reviewer"} {
		g.board.Plan.People["outsider"] = role
		if r, _ := g.boardCommand(nil, operation{Action: "assign", Path: "form", Revision: 1, Ref: "outsider"}); r.Result != "assignment denied" {
			t.Fatal(r)
		}
	}
	for i := 1; i <= 300; i++ {
		r, err := g.boardCommand(nil, operation{Action: "assign", Path: "form", Revision: uint64(i), Ref: "ben"})
		if err != nil || r.Result != "updated" {
			t.Fatal(err, r)
		}
	}
	if len(g.board.History) != 256 {
		t.Fatal("history not bounded")
	}
	if r, _ := g.boardCommand(nil, operation{Action: "assign", Path: "form", Revision: 1, Ref: "ada"}); r.Result != "stale revision" {
		t.Fatal(r)
	}
}
func TestRestoreRejectsChangedRolesOrInventedApproval(t *testing.T) {
	for _, change := range []func(*workboard){
		func(b *workboard) { b.Plan.People["ada"] = "viewer" },
		func(b *workboard) { b.Rows["form"] = progress{Owner: "ada", Revision: 0, Stage: "done"} },
		func(b *workboard) {
			b.Rows["journey"] = progress{Owner: "eve", Revision: 5, Stage: "done", Evidence: "test-bypassed"}
		},
		func(b *workboard) { b.Rows["form"] = progress{Owner: "ada", Revision: 3, Stage: "working"} },
	} {
		b := newBoard(loginPlan(t))
		change(b)
		if newBoard(loginPlan(t)).restore(b.boardState) == nil {
			t.Fatal("invalid checkpoint accepted")
		}
	}
}
