// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	tea "github.com/charmbracelet/bubbletea"
)

// Keep only the board fields. A confirmation belongs to one snapshot of a
// task, never the row that happens to occupy its position on the next update.
type boardTask struct {
	ID, Repo, Title, State, Assignee, Machine string
	Updated                                   string `json:"updated_at"`
	Result                                    struct {
		PR string `json:"pr_url"`
	}
}

var (
	namedAgent  = regexp.MustCompile(`^[a-z][a-z0-9_-]*:[A-Za-z0-9_-]+$`)
	boardTaskID = regexp.MustCompile(`^tsk_[a-zA-Z0-9_]{4,}$`)
	boardPR     = regexp.MustCompile(`^https://github\.com/[\w.-]+/[\w.-]+/pull/[1-9][0-9]*$`)
)

type taskPanel struct {
	rows                               []boardTask
	sel                                int
	confirm                            *boardTask
	loading, again, discard, finishing bool
	err                                error
}

type tasksLoaded struct {
	Tasks []boardTask `json:"tasks"`
	err   error
}
type taskFinished struct {
	id  string
	err error
}

// Follow board refreshes only while the Tasks tab is visible. Collapse bursts
// of stream events into one trailing read, independent of agent and inbox I/O.
func (b *boardModel) loadTasks() tea.Cmd {
	p := &b.tasks
	if b.tab != tasksTab || p.finishing {
		return nil
	}
	if p.loading {
		p.again = true
		return nil
	}
	p.loading = true
	m := b.m
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		var msg tasksLoaded
		msg.err = m.call(ctx, "/coordination/tasks", nil, "", &msg)
		if msg.err == nil && msg.Tasks == nil {
			msg.err = fmt.Errorf("server did not return a task list")
		}
		return msg
	}
}

func (b boardModel) visibleTasks() []boardTask {
	q := strings.ToLower(strings.TrimSpace(b.filters[tasksTab]))
	if q == "" {
		return b.tasks.rows
	}
	var rows []boardTask
	for _, t := range b.tasks.rows {
		if containsBoardText(q, t.ID, t.Repo, t.Title, t.State, t.Assignee, t.Machine, t.Result.PR) {
			rows = append(rows, t)
		}
	}
	return rows
}

func (b boardModel) selectedTask() *boardTask {
	rows := b.visibleTasks()
	if b.tasks.sel < 0 || b.tasks.sel >= len(rows) {
		return nil
	}
	return &rows[b.tasks.sel]
}

func (b *boardModel) acceptTasks(msg tasksLoaded) tea.Cmd {
	p := &b.tasks
	p.loading = false
	again, discard := p.again, p.discard
	p.again, p.discard = false, false
	if discard || p.finishing {
		return b.loadTasks()
	}
	old := b.selectedTask()
	p.err, p.rows = msg.err, []boardTask{}
	if msg.err == nil {
		for _, t := range msg.Tasks {
			switch t.State {
			case "completed", "cancelled", "failed":
				continue
			}
			p.rows = append(p.rows, t)
		}
	}
	if old != nil {
		p.sel = slices.IndexFunc(b.visibleTasks(), func(t boardTask) bool { return t.ID == old.ID })
	}
	if next := b.selectedTask(); p.confirm != nil && (next == nil || *next != *p.confirm) {
		p.confirm = nil
		b.notice = "Task changed. Review it again."
	}
	if again {
		return b.loadTasks()
	}
	return nil
}

func (b boardModel) taskRows() (string, int) {
	if b.tasks.err != nil {
		return "Tasks unavailable. Check the server and task access.", -1
	}
	if b.tasks.rows == nil && b.tasks.loading {
		return "Loading tasks…", -1
	}
	rows := b.visibleTasks()
	if len(rows) == 0 {
		if b.filters[tasksTab] != "" {
			return "No matches. Esc clears the filter.", -1
		}
		return "No open tasks.", -1
	}
	var lines []string
	focus := -1
	for i, t := range rows {
		mark := " "
		if i == b.tasks.sel {
			mark, focus = "›", len(lines)
		}
		lines = append(lines, mark+" "+clean(t.State+" · "+t.Repo+" · "+t.Title))
		detail := clean(t.ID)
		if t.Machine != "" {
			detail = clean(t.Machine) + " · " + detail
		}
		if t.Assignee != "" {
			detail = clean(t.Assignee) + " · " + detail
			kind, _, _ := strings.Cut(t.Assignee, ":")
			if t.State == "ready" && namedAgent.MatchString(t.Assignee) && !slices.Contains([]string{"any", "key", "person", "sig"}, kind) {
				detail = "assigned but not started · " + detail
			}
		}
		if boardPR.MatchString(t.Result.PR) {
			detail = t.Result.PR + " · " + detail
		}
		lines = append(lines, "  "+detail)
	}
	return strings.Join(lines, "\n"), focus
}

func (b *boardModel) taskKey(key string) tea.Cmd {
	t := b.selectedTask()
	if t == nil || b.tasks.finishing {
		return nil
	}
	switch key {
	case "o":
		if !boardPR.MatchString(t.Result.PR) {
			b.notice = "No linked GitHub pull request."
			return nil
		}
		b.notice = "Opening " + t.Result.PR
		openURL(t.Result.PR)
	case "d":
		// Match FinishTask. Never try to complete an active worker's attempt.
		switch t.State {
		case "queued", "ready", "blocked", "needs_attention":
		default:
			b.notice = "This task must be finished by its worker or recovered."
			return nil
		}
		if !boardTaskID.MatchString(t.ID) {
			b.notice = "Invalid task ID."
			return nil
		}
		b.tasks.confirm = t
		b.notice = ""
	case "enter":
		if b.tasks.confirm == nil || *b.tasks.confirm != *t {
			return nil
		}
		b.tasks.confirm, b.tasks.finishing = nil, true
		b.notice = "Finishing task…"
		m, id := b.m, t.ID
		return func() tea.Msg {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			var result boardTask
			err := m.call(ctx, "/coordination/tasks/"+id+"/finish", map[string]string{"state": "completed"}, "", &result)
			if err == nil && (result.ID != id || result.State != "completed") {
				err = fmt.Errorf("server did not confirm completion")
			}
			return taskFinished{id, err}
		}
	}
	return nil
}
