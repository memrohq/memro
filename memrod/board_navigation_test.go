// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"fmt"
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/x/ansi"
)

func boardStep(b *boardModel, msg tea.Msg) tea.Cmd {
	next, cmd := b.Update(msg)
	*b = next.(boardModel)
	return cmd
}

func boardType(b *boardModel, text string) tea.Cmd {
	return boardStep(b, tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune(text)})
}

func boardPress(b *boardModel, k tea.KeyType) tea.Cmd {
	return boardStep(b, tea.KeyMsg{Type: k})
}

func TestBoardNavigationLiveSelection(t *testing.T) {
	a := boardAgent{Session: "codex:A", State: "working", holds: []boardHold{{Resource: "project/api.ts", LeaseID: "one"}}}
	c := boardAgent{Session: "codex:C", State: "working"}
	b := boardModel{data: boardData{Agents: []boardAgent{a, c}}}
	reload := func(agents ...boardAgent) { boardStep(&b, boardLoaded{data: boardData{Agents: agents}}) }
	boardType(&b, "r")
	reload(c, a)
	if b.sel != 1 || b.confirm != a.Session {
		t.Fatal("refresh lost the selected holder")
	}
	a.holds = []boardHold{{Resource: "project/api.ts", LeaseID: "two"}}
	reload(c, a)
	if b.confirm != "" || boardType(&b, "r") != nil {
		t.Fatal("new lease inherited a confirmation")
	}
	reload(c)
	if b.selected() != nil || b.confirm != "" {
		t.Fatal("replacement selected without a keypress")
	}
	for _, key := range []string{"r", "m", "u", "o", "t", "a", "d"} {
		if boardType(&b, key) != nil || b.tab != agentsTab {
			t.Fatalf("action %s after selection disappeared", key)
		}
	}
	boardPress(&b, tea.KeyDown)
	boardType(&b, "m")
	if b.chat != "@codex:C " {
		t.Fatalf("wrong target %q", b.chat)
	}
}

func TestBoardNavigationFiltersBeforeActions(t *testing.T) {
	d, err := parseBoard([]byte(boardFixture))
	if err != nil {
		t.Fatal(err)
	}
	b := boardModel{data: d}
	boardType(&b, "/")
	for _, s := range []string{"q", "r", "d"} {
		if boardType(&b, s) != nil || b.confirm != "" {
			t.Fatal("filter input fired an action")
		}
	}
	if !strings.Contains(b.View(), "No matches") {
		t.Fatal(b.View())
	}
	boardPress(&b, tea.KeyEsc)
	boardType(&b, "/")
	boardType(&b, "A.GO界")
	boardPress(&b, tea.KeyBackspace)
	boardPress(&b, tea.KeyEnter)
	if b.selected().Session != "codex:mac1" || strings.Contains(b.View(), "win1") {
		t.Fatal(b.View())
	}
	boardType(&b, "r")
	if b.confirm != "codex:mac1" || !strings.Contains(b.notice, "2 file") {
		t.Fatal(b.notice)
	}
	boardType(&b, "4")
	boardType(&b, "/")
	boardType(&b, "B.go")
	boardPress(&b, tea.KeyEnter)
	v := b.View()
	if !strings.Contains(v, "codex:mac1") || !strings.Contains(v, "b.go") || strings.Contains(v, "a.go") {
		t.Fatal(v)
	}
	boardType(&b, "1")
	boardType(&b, "u")
	if b.chat != "@codex:mac1 URGENT: " || len(b.data.Agents[1].Held) != 2 {
		t.Fatal("filtered action changed target or lost holds")
	}
}

func TestBoardNavigationAllTabsAndResize(t *testing.T) {
	d := boardData{}
	used := 22.0
	for i := 0; i < 42; i++ {
		id := fmt.Sprintf("agent-%02d", i)
		name := fmt.Sprintf("repo/file-%02d.go", i)
		d.Agents = append(d.Agents, boardAgent{Session: id, Machine: "› fake\033[2J界", Quota: &boardQuota{UsedPercent: &used}, State: "working", Held: []string{name}, Conflicts: []boardConflict{{With: "peer", Files: []string{name}}}})
		d.Inbox = append(d.Inbox, boardInboxItem{Kind: "question", Session: id, Detail: name})
		d.Messages = append(d.Messages, boardMessage{From: id, To: "peer", Text: name})
	}
	b := boardModel{data: d, width: 52, height: 7}
	for tab, label := range []string{"1 Agents", "2 Feed", "3 Chat", "4 Files", "5 Conflicts", "6 Inbox (42)"} {
		if b.tab != tab || !strings.Contains(b.View(), label) {
			t.Fatalf("tab %d: %s", tab, b.View())
		}
		if tab != chatTab {
			for i := 0; i < 110; i++ {
				boardPress(&b, tea.KeyDown)
			}
			if !strings.Contains(b.View(), "agent-41") {
				t.Fatalf("last entry missing: %s", b.View())
			}
			boardPress(&b, tea.KeyUp)
			if tab != agentsTab && b.sel != 40 {
				t.Fatalf("hidden selection changed to %d", b.sel)
			}
		}
		for _, size := range []tea.WindowSizeMsg{{Width: 30, Height: 5}, {Width: 10, Height: 2}, {Width: 52, Height: 7}} {
			boardStep(&b, size)
			v := b.View()
			if strings.Contains(v, "\033[2J") || strings.Count(v, "\n")+1 > size.Height {
				t.Fatalf("unsafe or too tall: %q", v)
			}
			for _, line := range strings.Split(v, "\n") {
				if ansi.StringWidth(line) > size.Width {
					t.Fatalf("too wide: %q", line)
				}
			}
		}
		boardPress(&b, tea.KeyTab)
	}
	if b.tab != tasksTab || !strings.Contains(b.View(), "7 Tasks") {
		t.Fatal(b.View())
	}
	boardPress(&b, tea.KeyTab)
	if b.tab != agentsTab || !strings.Contains(b.View(), "agent-40") {
		t.Fatal(b.View())
	}
}

func TestBoardFeedFilterUsesRepoAndMessageParticipants(t *testing.T) {
	d := boardData{Agents: []boardAgent{{Session: "s", Repo: "BILLING"}}, Messages: []boardMessage{{From: "s", To: "a", Text: "first"}, {From: "b", To: "s", Text: "second"}, {From: "b", To: "c", Text: "unrelated"}}}
	if items := d.filtered(feedTab, "billing").Messages; len(items) != 2 || items[1].Text != "second" {
		t.Fatal(items)
	}
	if items := d.filtered(feedTab, "unrelated").Messages; len(items) != 1 {
		t.Fatal(items)
	}
}

func TestBoardChatCompletionAndEditing(t *testing.T) {
	b := boardModel{tab: chatTab, data: boardData{Agents: []boardAgent{{Session: "agent-one"}, {Session: "agent-two"}, {Session: "agent-one\nbad"}}}}
	boardType(&b, "@agent")
	boardPress(&b, tea.KeyTab)
	if b.chat != "@agent" || !strings.Contains(b.View(), "agent-two") {
		t.Fatal(b.View())
	}
	boardType(&b, "-o")
	boardPress(&b, tea.KeyTab)
	if b.chat != "@agent-one " {
		t.Fatal(b.chat)
	}
	boardType(&b, "hello")
	boardStep(&b, tea.KeyMsg{Type: tea.KeySpace, Runes: []rune{' '}})
	boardType(&b, "world")
	if b.chat != "@agent-one hello world" {
		t.Fatal(b.chat)
	}
	boardPress(&b, tea.KeyEsc)
	if b.tab != agentsTab {
		t.Fatal(b.tab)
	}
}

func TestBoardTimelineNavigation(t *testing.T) {
	b := boardModel{data: boardData{Agents: []boardAgent{{Session: "a"}, {Session: "b"}}}, width: 45, height: 5}
	boardType(&b, "t")
	msg := timelineLoaded{session: "a", lines: []string{"one", "two", "three", "four"}}
	boardPress(&b, tea.KeyDown)
	boardStep(&b, msg)
	if len(b.lines) > 0 {
		t.Fatal("late timeline replaced a different agent")
	}
	boardType(&b, "t")
	msg.session = "b"
	boardStep(&b, msg)
	boardPress(&b, tea.KeyDown)
	if !strings.Contains(b.View(), "four") || b.sel != 1 {
		t.Fatal(b.View())
	}
	boardType(&b, "m")
	if b.tab != agentsTab {
		t.Fatal("acted on a hidden row")
	}
	boardPress(&b, tea.KeyEsc)
	if len(b.lines) > 0 || !strings.Contains(b.View(), "working") && !strings.Contains(b.View(), "›") {
		t.Fatal(b.View())
	}
}

func TestBoardLostSelectionSurvivesFilterChanges(t *testing.T) {
	t.Setenv("MEMRO_HUMAN_SESSION_TOKEN", "fixture")
	a := boardAgent{Session: "agent-A", State: "waiting"}
	other := boardAgent{Session: "agent-B", State: "waiting"}
	b := boardModel{m: &memro{}, loaded: true, data: boardData{Agents: []boardAgent{a, other}}}
	boardType(&b, "/")
	boardType(&b, "agent-A")
	boardPress(&b, tea.KeyEnter)
	boardStep(&b, boardLoaded{data: boardData{Agents: []boardAgent{other}}})
	boardPress(&b, tea.KeyEsc)
	assertNoTarget := func() {
		t.Helper()
		if boardType(&b, "a") != nil || boardType(&b, "d") != nil || b.selected() != nil {
			t.Fatal("filter change retargeted an approval without an explicit selection")
		}
	}
	assertNoTarget()
	boardType(&b, "/")
	boardType(&b, "none")
	boardPress(&b, tea.KeyEnter)
	boardPress(&b, tea.KeyDown) // no matching agent to select
	boardPress(&b, tea.KeyEsc)
	assertNoTarget()
	boardType(&b, "/")
	boardType(&b, "agent-B")
	boardPress(&b, tea.KeyEnter)
	assertNoTarget()
	boardPress(&b, tea.KeyDown)
	if b.selected() == nil || b.selected().Session != other.Session || boardType(&b, "a") == nil {
		t.Fatal("an explicit pick should enable approval")
	}
}

func TestBoardLostSelectionKeepsActionResult(t *testing.T) {
	for _, refreshFirst := range []bool{false, true} {
		b := boardModel{data: boardData{Agents: []boardAgent{{Session: "a"}}}, width: 48, height: 5}
		b.filters[agentsTab] = "a"
		gone := boardLoaded{data: boardData{Agents: []boardAgent{{Session: "b"}}}}
		failed := chatSent{to: "a", err: fmt.Errorf("approval declined")}
		if refreshFirst {
			boardStep(&b, gone)
			boardStep(&b, failed)
		} else {
			boardStep(&b, failed)
			boardStep(&b, gone)
		}
		v := b.View()
		if !strings.Contains(v, "approval declined") || !strings.Contains(v, "Pick an agent") || strings.Count(v, "\n") >= b.height {
			t.Fatalf("refresh first %v: %s", refreshFirst, v)
		}
	}
}
