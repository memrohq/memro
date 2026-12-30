// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"strings"
	"testing"
	"time"
)

func TestRankSuggestions(t *testing.T) {
	now := time.Now()
	idle := func(id string, used float64) suggestionRow {
		r := suggestionRow{session: "codex:" + id, repo: "memro", status: suggestionStatus{Event: now.UnixMilli(), State: "idle", Tool: "codex", Machine: "mac"}}
		r.status.Quota.Used = &used
		return r
	}
	old := idle("old", 1)
	old.status.Event = now.Add(-11 * time.Minute).UnixMilli()
	busy := idle("busy", 1)
	busy.status.State = "working"
	busy.status.Event++
	other := idle("other", 1)
	other.repo = "other"
	helper := idle("helper", 1)
	helper.status.Parent = "codex:root"
	amb := idle("amb", 1)
	amb.status.Machine = "windows"
	expired := idle("expired", 0)
	expired.status.Quota.Reset = &now
	missing := idle("missing", 0)
	missing.status.Quota.Used = nil
	rows := []suggestionRow{idle("busy", 1), busy, old, other, helper, amb, idle("amb", 1), idle("current", 1), idle("low", 85), expired, missing, idle("a", 60), idle("b", 10), idle("b", 10)}
	task := &Task{Assignee: "codex:current"}
	got := rankSuggestions(task, "memro", rows, nil, true, now)
	if len(got) != 3 || got[0].Session != "codex:b" || got[1].Session != "codex:a" || got[2].Session != "codex:expired" || got[2].Remaining != nil {
		t.Fatalf("%+v", got)
	}
	if got := rankSuggestions(task, "memro", rows[:9], nil, true, now); len(got) != 0 {
		t.Fatalf("ineligible %+v", got)
	}
}

func TestSuggestionRequirements(t *testing.T) {
	now := time.Now()
	hash := strings.Repeat("a", 64)
	row := suggestionRow{session: "claude-code:abc", repo: hash, status: suggestionStatus{Event: now.UnixMilli(), State: "idle", Tool: "claude-code", Machine: "mac", Repo: "memro"}}
	can := true
	task := &Task{Assignee: "any:claude", Requires: TaskRequirements{Repos: []string{"api"}, CanCommit: &can}}
	worker := CoordinationWorker{Machine: "mac", SlotsFree: 1, Repos: []string{"api"}, Tools: []WorkerTool{{Kind: "codex", CanCommit: true}, {Kind: "claude"}}}
	check := func(want int) {
		t.Helper()
		got := rankSuggestions(task, hash, []suggestionRow{row}, []CoordinationWorker{worker}, true, now)
		if len(got) != want {
			t.Fatalf("want %d, got %+v", want, got)
		}
	}
	check(0)
	worker.Tools[1].CanCommit = true
	check(1)
	worker.SlotsFree = 0
	check(0)
	worker.SlotsFree = 1
	task.Machine = new(string)
	*task.Machine = "win"
	check(0)
	task.Machine = nil
	task.Assignee = "any:codex"
	check(0)
	task.Assignee = ""
	row.repo = strings.Repeat("b", 64)
	row.status.Repo = hash
	check(0)
}
