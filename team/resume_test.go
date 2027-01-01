// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"strings"
	"testing"
	"time"
)

func TestRecoveryCheckFollowsTicketAcrossAssignments(t *testing.T) {
	g := gateway{board: newBoard(loginPlan(t)), project: "shop", now: time.Now}
	b := g.board
	assign := func(owner string) {
		t.Helper()
		out, err := g.boardCommand(nil, operation{Action: "assign", Path: "form", Revision: b.Rows["form"].Revision, Ref: owner})
		if err != nil || out.Result != "updated" {
			t.Fatal(out, err)
		}
	}
	assign("ben")
	assign("ada")
	if strings.Contains(g.view("board"), "checked") {
		t.Fatal("assignment alone triggered an interruption")
	}
	ada := &member{person: "ada", name: "desk"}
	ben := &member{person: "ben", name: "phone"}
	check := operation{Action: "start", Path: "form", Revision: 3, Ref: "checked"}
	if out, err := g.boardCommand(ada, check); err != nil || out.Result != "invalid" {
		t.Fatal("accepted blanket confirmation on a fresh task", out, err)
	}

	// Simulate a persisted start whose live grant is gone.
	b.Rows["form"] = progress{Owner: "ada", Revision: 4, Stage: "ready"}
	if err := g.record(ada, "start", "form"); err != nil {
		t.Fatal(err)
	}
	assign("ben")
	var html strings.Builder
	if err := renderHTML(&html, g.snapshot()); err != nil {
		t.Fatal(err)
	}
	for _, view := range []string{html.String(), g.view("board")} {
		if !strings.Contains(view, "@ada on desk") || !strings.Contains(view, "start form v5 checked") || !strings.Contains(view, "web/login") {
			t.Fatal("missing prior editor, path or current revision")
		}
	}
	check.Revision = 5
	if out, err := g.boardCommand(ada, check); err != nil || out.Result != "not assigned" {
		t.Fatal(out, err)
	}
	check.Ref = "yes"
	if out, err := g.boardCommand(ben, check); err != nil || out.Result != "invalid" {
		t.Fatal(out, err)
	}
	for _, args := range []string{"start form v5 yes", "start form 5 checked extra", "renew form 5 checked"} {
		if _, ok := parseTicket(strings.Fields(args)); ok {
			t.Fatal(args)
		}
	}

	for i := 0; i < 256; i++ {
		if err := g.record(nil, "lock", ""); err != nil {
			t.Fatal(err)
		}
	}
	check.Ref = ""
	out, err := g.boardCommand(ben, check)
	if err != nil || out.Result != "check prior work" || !strings.Contains(out.View, "outside the activity history") || strings.Contains(out.View, "@ada") {
		t.Fatal("lost guard or invented prior editor after rollover", out, err)
	}
}

func TestRecoveryCheckClearsAfterCleanPause(t *testing.T) {
	g, cert := boardFixture(t, engine(t, false))
	a := addDevice(t, g, cert, "ada", "desk")
	action(t, a, "start form 1", "granted")
	action(t, a, "pause form 2", "updated")
	action(t, a, "start form 3", "granted")
	if strings.Contains(action(t, a, "board", "board").View, "checked") {
		t.Fatal("working task got a recovery prompt")
	}
}
