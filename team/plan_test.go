// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"slices"
	"strings"
	"testing"
)

func loginPlan(t *testing.T) plan {
	t.Helper()
	p, err := propose("shop", "Build a secure login page", "ada,ben,cam,dan,eve")
	if err != nil {
		t.Fatal(err)
	}
	return p
}
func TestFiveOwnersCoverLogin(t *testing.T) {
	p := loginPlan(t)
	if err := p.validate(); err != nil {
		t.Fatal(err)
	}
	if len(p.Tasks) != 5 || len(p.Required) != 5 {
		t.Fatal("missing login outcomes")
	}
	seen := map[string]bool{}
	for _, task := range p.Tasks {
		seen[task.Owner] = true
	}
	if len(seen) != 5 || p.Tasks[1].ID != "password" || !slices.Equal(p.Tasks[3].After, []string{"password", "session"}) || !slices.Equal(p.Tasks[4].After, []string{"form", "endpoint"}) {
		t.Fatal(p)
	}
	if !strings.Contains(p.Tasks[4].Check, "logout") {
		t.Fatal("journey lacks logout")
	}
}
func TestPlanRejectsIncompleteOrUnsafeWork(t *testing.T) {
	for name, change := range map[string]func(*plan){
		"forgot password":     func(p *plan) { p.Tasks = slices.Delete(p.Tasks, 1, 2) },
		"removed requirement": func(p *plan) { p.Required = slices.Delete(p.Required, 1, 2); p.Tasks = slices.Delete(p.Tasks, 1, 2) },
		"duplicate":           func(p *plan) { p.Tasks[2].ID = "form" },
		"duplicate work":      func(p *plan) { p.Tasks[1].Title = " SIGN-in FORM " },
		"nested path":         func(p *plan) { p.Tasks[2].Path = "Web/Login/other" },
		"unknown":             func(p *plan) { p.Tasks[2].After = []string{"missing"} },
		"cycle":               func(p *plan) { p.Tasks[1].After = []string{"journey"} },
		"escape":              func(p *plan) { p.Tasks[1].Path = "../private" },
		"blank":               func(p *plan) { p.Tasks[0].Check = "  " },
		"role":                func(p *plan) { p.People["ben"] = "viewer" },
		"hidden":              func(p *plan) { p.Tasks[0].Title = "form\033[2J" },
		"unknown owner":       func(p *plan) { p.Tasks[0].Owner = "stranger" },
		"bad reviewer":        func(p *plan) { p.People["odd"] = "admin" },
	} {
		t.Run(name, func(t *testing.T) {
			p := loginPlan(t)
			change(&p)
			if p.validate() == nil {
				t.Fatal("accepted")
			}
		})
	}
}
func TestGeneralGoalAndExplicitOutcomes(t *testing.T) {
	for _, goal := range []string{"Build a sales report", "Filter results;Export the report;Check exported rows"} {
		p, err := propose("reports", goal, "ann,bob")
		if err != nil || len(p.Tasks) < 3 || p.validate() != nil || !strings.Contains(p.Tasks[0].Title, strings.Split(goal, ";")[0]) {
			t.Fatal(p, err)
		}
	}
	for _, owners := range []string{"", "ada,ada", "host", "../bad"} {
		if _, err := propose("shop", "login", owners); err == nil {
			t.Fatal(owners)
		}
	}
}

func TestSignInPreservesExtraOutcomesAndRequiresIntegration(t *testing.T) {
	p, err := propose("shop", "Login;Require a second factor;Reset password", "ada,ben")
	if err != nil || len(p.Tasks) != 7 || !slices.Contains(p.Tasks[6].After, "part-2") || !slices.Contains(p.Tasks[6].After, "part-3") {
		t.Fatal(p, err)
	}
	p.Tasks[3].After = []string{"session"}
	if p.validate() == nil {
		t.Fatal("endpoint can skip verification")
	}
}
