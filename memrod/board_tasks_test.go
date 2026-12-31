// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
)

func TestBoardTasksLoadFilterAndFinish(t *testing.T) {
	var finishes atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fixture" {
			t.Error("missing board credentials")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /coordination/tasks":
			if finishes.Load() > 0 {
				fmt.Fprint(w, `{"tasks":[]}`)
				return
			}
			fmt.Fprint(w, `{"tasks":[
				{"id":"tsk_1111","title":"Build app","state":"running"},
				{"id":"tsk_2222","title":"Repair rounding","state":"ready","assignee":"codex:mac","repo":"shop","result":{"pr_url":"https://github.com/o/shop/pull/12"}},
				{"id":"tsk_3333","title":"Closed","state":"completed"},
				{"id":"tsk_4444","title":"Closed","state":"cancelled"},
				{"id":"tsk_5555","title":"Closed","state":"failed"}]}`)
		case "POST /coordination/tasks/tsk_2222/finish":
			var body map[string]string
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body) != 1 || body["state"] != "completed" {
				t.Errorf("unexpected finish body: %v", body)
			}
			finishes.Add(1)
			fmt.Fprint(w, `{"id":"tsk_2222","state":"completed"}`)
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL)
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	b := boardModel{m: &memro{api: srv.URL, key: "fixture", client: srv.Client()}}
	load := boardType(&b, "7")
	if load == nil || !strings.Contains(b.View(), "Loading tasks") {
		t.Fatal(b.View())
	}
	boardStep(&b, load())
	if v := b.View(); !strings.Contains(v, "7 Tasks") || !strings.Contains(v, "› running") || !strings.Contains(v, "https://github.com/o/shop/pull/12") || strings.Contains(v, "Closed") {
		t.Fatal(v)
	}
	boardType(&b, "d")
	if b.tasks.confirm != nil || boardPress(&b, tea.KeyEnter) != nil {
		t.Fatal("attempted to finish a running task")
	}
	boardType(&b, "/")
	boardType(&b, "SHOP")
	boardPress(&b, tea.KeyEnter)
	if v := b.View(); strings.Contains(v, "Build app") || !strings.Contains(v, "› ready · shop · Repair rounding") {
		t.Fatal(v)
	}
	boardType(&b, "d")
	boardPress(&b, tea.KeyEsc)
	if boardPress(&b, tea.KeyEnter) != nil || b.filters[tasksTab] != "SHOP" {
		t.Fatal("cancel should preserve the filter and drop the confirmation")
	}
	if boardType(&b, "d") != nil || !strings.Contains(b.View(), "Enter to finish") {
		t.Fatal(b.View())
	}
	cmd := boardPress(&b, tea.KeyEnter)
	if cmd == nil || boardPress(&b, tea.KeyEnter) != nil {
		t.Fatal("expected one finish command")
	}
	refresh := boardStep(&b, cmd())
	if finishes.Load() != 1 || refresh == nil || !strings.Contains(b.notice, "Finished tsk_2222") {
		t.Fatal(b.View())
	}
	boardStep(&b, refresh())
	boardPress(&b, tea.KeyEsc)
	if !strings.Contains(b.View(), "No open tasks") {
		t.Fatal(b.View())
	}
}

func TestBoardTasksRefreshAndSelection(t *testing.T) {
	a := boardTask{ID: "tsk_aaaa", Title: "First", State: "blocked"}
	c := boardTask{ID: "tsk_cccc", Title: "Second", State: "ready"}
	b := boardModel{tab: tasksTab}
	refresh := func(rows ...boardTask) { boardStep(&b, tasksLoaded{Tasks: rows}) }
	refresh(a, c)
	boardType(&b, "d")
	refresh(c, a)
	if b.tasks.sel != 1 || b.tasks.confirm == nil {
		t.Fatal("lost stable task on reorder")
	}
	a.Assignee = "codex:new"
	refresh(c, a)
	if b.tasks.confirm != nil || boardPress(&b, tea.KeyEnter) != nil {
		t.Fatal("reassigned task inherited confirmation")
	}
	boardType(&b, "d")
	refresh(c)
	if b.selectedTask() != nil || b.tasks.confirm != nil || boardPress(&b, tea.KeyEnter) != nil {
		t.Fatal("finish redirected after task disappeared")
	}
	boardPress(&b, tea.KeyDown)
	boardType(&b, "d")
	boardPress(&b, tea.KeyTab)
	if b.tasks.confirm != nil || b.tab != agentsTab {
		t.Fatal("confirmation survived leaving the tab")
	}
}

func TestBoardTasksStaleResponseAndErrors(t *testing.T) {
	b := boardModel{tab: tasksTab}
	if b.loadTasks() == nil || b.loadTasks() != nil {
		t.Fatal("overlapping loads")
	}
	boardStep(&b, taskFinished{id: "tsk_aaaa", err: fmt.Errorf("conflict")})
	stale := tasksLoaded{Tasks: []boardTask{{ID: "tsk_aaaa", State: "ready"}}}
	if boardStep(&b, stale) == nil || b.selectedTask() != nil || !strings.Contains(b.notice, "not confirmed") {
		t.Fatal("stale list restored a task or finish was misreported")
	}
	boardStep(&b, tasksLoaded{err: fmt.Errorf("unavailable")})
	if !strings.Contains(b.View(), "Tasks unavailable") || b.err != nil || boardType(&b, "d") != nil {
		t.Fatal("a task list failure must not disable the board or allow actions")
	}
}

func TestBoardTasksValidateTargetsAndScroll(t *testing.T) {
	b := boardModel{tab: tasksTab, width: 45, height: 6}
	for i := 0; i < 22; i++ {
		row := boardTask{ID: "tsk_../other", State: "ready", Title: fmt.Sprintf("Task-%02d\033[2J", i)}
		row.Result.PR = "https://github.com/o/shop/pull/12;echo"
		b.tasks.rows = append(b.tasks.rows, row)
	}
	for range 30 {
		boardPress(&b, tea.KeyDown)
	}
	if v := b.View(); !strings.Contains(v, "Task-21") || strings.Contains(v, "\033[2J") || strings.Count(v, "\n") >= b.height {
		t.Fatal(v)
	}
	boardType(&b, "o")
	if !strings.Contains(b.notice, "No linked") {
		t.Fatal("unsafe PR accepted")
	}
	boardType(&b, "d")
	if b.tasks.confirm != nil {
		t.Fatal("invalid task ID accepted")
	}
}

func TestIdleQueueVisibility(t *testing.T) {
	data, err := parseBoard([]byte(`{"claims":[{"resource":"agents/codex:a","session_id":"codex:a","heartbeat_at":"2026-12-31T04:00:00Z","status":{"state":"idle"}}],
 "intents":[{"resource":"inbox/codex:a","created_at":"2026-12-31T04:01:00Z"},{"resource":"inbox/codex:a","created_at":"2026-12-31T03:59:00Z"},{"resource":"inbox/codex:b","created_at":"2026-12-31T04:01:00Z"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if got := renderAgents(data.Agents, 100, 0); !strings.Contains(got, "1 message since idle") {
		t.Fatal(got)
	}
	var b boardModel
	b.tasks.rows = []boardTask{{State: "ready", Assignee: "codex:a"}, {State: "running", Assignee: "codex:a"}, {State: "ready", Assignee: "any:codex"}}
	if got, _ := b.taskRows(); strings.Count(got, "assigned but not started") != 1 {
		t.Fatal(got)
	}
}
