// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"fmt"
	"slices"
	"strings"
	"unicode"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/x/ansi"
)

const (
	agentsTab = iota
	feedTab
	chatTab
	filesTab
	conflictsTab
	inboxTab
	tasksTab
	boardTabs
)

func containsBoardText(q string, fields ...string) bool {
	for _, s := range fields {
		if strings.Contains(strings.ToLower(clean(s)), q) {
			return true
		}
	}
	return false
}

// Filter the data, never the rendered lines: keep the sender with a message,
// the holder with a file and all the original holds for release confirmation.
func (d boardData) filtered(tab int, query string) boardData {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		return d
	}
	var out boardData
	matches := func(fields ...string) bool { return containsBoardText(q, fields...) }
	switch tab {
	case feedTab:
		related := map[string]bool{}
		for _, a := range d.Agents {
			if matches(a.Repo, a.Machine, a.Branch) {
				related[a.Session] = true
			}
		}
		for _, m := range d.Messages {
			if matches(m.From, m.To, m.Text) || related[m.From] || related[m.To] || (m.FromPerson && matches("you (app)")) {
				out.Messages = append(out.Messages, m)
			}
		}
	case inboxTab:
		for _, it := range d.Inbox {
			if matches(it.Session, it.Machine, it.Kind, it.Detail, it.Resource, it.OtherPerson) {
				out.Inbox = append(out.Inbox, it)
			}
		}
	default:
		for _, a := range d.Agents {
			holder := matches(a.Session, a.Machine, a.Repo)
			switch tab {
			case agentsTab:
				if !holder && !matches(a.Now, a.Task, a.State, strings.ReplaceAll(a.State, "_", " "), a.Branch) && !matches(a.Held...) {
					continue
				}
			case filesTab:
				if !holder {
					files := a.Held
					a.Held = nil
					for _, file := range files {
						if matches(file) {
							a.Held = append(a.Held, file)
						}
					}
				}
				if len(a.Held) == 0 {
					continue
				}
			case conflictsTab:
				conflicts := a.Conflicts
				a.Conflicts = nil
				for _, c := range conflicts {
					if holder || matches(c.With) || matches(c.Files...) {
						a.Conflicts = append(a.Conflicts, c)
					}
				}
				if len(a.Conflicts) == 0 {
					continue
				}
			}
			out.Agents = append(out.Agents, a)
		}
	}
	return out
}

func (b boardModel) agents() []boardAgent {
	return b.data.filtered(agentsTab, b.filters[agentsTab]).Agents
}

func (b boardModel) selected() *boardAgent {
	agents := b.agents()
	if b.sel < 0 || b.sel >= len(agents) {
		return nil
	}
	return &agents[b.sel]
}

// A live refresh can reorder waiting agents. Never redirect a pending action
// to the agent that happens to inherit the selected row.
func (b *boardModel) refresh(data boardData) {
	old := b.selected()
	b.data = data
	if old == nil {
		return
	}
	agents := b.agents()
	b.sel = slices.IndexFunc(agents, func(a boardAgent) bool { return a.Session == old.Session })
	if b.sel < 0 {
		// Drop an obsolete release prompt, but keep results from actions
		// that completed just before the refresh.
		if b.confirm != "" {
			b.confirm, b.notice = "", ""
		}
		if b.tab == agentsTab {
			b.closeTimeline()
		}
	} else if b.confirm != "" && !slices.Equal(old.holds, agents[b.sel].holds) {
		b.confirm = ""
		b.notice = "Holds changed. Press r to review again."
	}
}

func (b *boardModel) closeTimeline() {
	b.timelineFor, b.lines, b.offset = "", nil, 0
}

func editBoardText(s string, k tea.KeyMsg) string {
	switch k.Type {
	case tea.KeyBackspace:
		if r := []rune(s); len(r) > 0 {
			return string(r[:len(r)-1])
		}
	case tea.KeySpace:
		return s + " "
	case tea.KeyRunes:
		return s + clean(string(k.Runes))
	}
	return s
}

func validRecipient(s string) bool {
	return s != "" && strings.IndexFunc(s, unicode.IsSpace) < 0 && s == clean(s)
}

// Complete only unambiguous, single-token session names. A list of candidates
// leaves the user in the editor instead of guessing a recipient.
func (b *boardModel) completeChat() bool {
	if !strings.HasPrefix(b.chat, "@") || strings.ContainsAny(b.chat, " \t") {
		return false
	}
	var names []string
	for _, a := range b.data.Agents {
		s := a.Session
		if validRecipient(s) && strings.HasPrefix(s, b.chat[1:]) {
			names = append(names, s)
		}
	}
	switch len(names) {
	case 0:
		b.notice = "No matching agent."
	case 1:
		b.chat, b.notice = "@"+names[0]+" ", ""
	default:
		b.notice = "Matches: " + strings.Join(names, " · ")
	}
	return true
}

func (b *boardModel) switchTab(tab int) {
	b.tab = tab
	b.closeTimeline()
	b.notice = ""
}

func (b *boardModel) editFilter(k tea.KeyMsg) {
	s := b.filters[b.tab]
	switch k.Type {
	case tea.KeyEnter:
		b.filtering = false
		return
	case tea.KeyEsc:
		s, b.filtering = "", false
	default:
		s = editBoardText(s, k)
	}
	if b.filters[b.tab] != s {
		old := b.selected()
		b.filters[b.tab], b.offset = s, 0
		if b.tab == tasksTab && b.tasks.sel >= 0 {
			b.tasks.sel = 0
		}
		// A lost session stays unselected until the user moves to a visible row.
		if b.tab == agentsTab && b.sel >= 0 {
			b.sel = 0
			if old != nil {
				b.sel = max(0, slices.IndexFunc(b.agents(), func(a boardAgent) bool { return a.Session == old.Session }))
			}
		}
	}
}

func (b boardModel) content(width int) (string, int) {
	if len(b.lines) > 0 {
		var lines []string
		for _, l := range b.lines {
			lines = append(lines, clean(l))
		}
		return strings.Join(lines, "\n"), -1
	}
	if b.tab == tasksTab {
		return b.taskRows()
	}
	d := b.data.filtered(b.tab, b.filters[b.tab])
	if strings.TrimSpace(b.filters[b.tab]) != "" && len(d.Agents)+len(d.Messages)+len(d.Inbox) == 0 {
		return "No matches. Esc clears the filter.", -1
	}
	switch b.tab {
	case agentsTab:
		return agentRows(d.Agents, width, b.sel)
	case feedTab:
		return renderFeed(d.Messages, width, len(d.Messages)), -1
	case chatTab:
		return renderFeed(d.Messages, width, 8), -1
	case filesTab:
		return renderFiles(d.Agents, width), -1
	case conflictsTab:
		return renderConflicts(d.Agents, width), -1
	case inboxTab:
		return renderInbox(d.Inbox, width), -1
	}
	return "", -1
}

func (b boardModel) dimensions() (int, int) {
	w, h := b.width, b.height
	if w <= 0 {
		w = 100
	}
	if h <= 0 {
		h = 24
	}
	return w, h
}

func (b boardModel) tooSmall() bool {
	w, h := b.dimensions()
	return h < 5 || w < 24
}

func inputTail(s string, width int) string {
	if n := ansi.StringWidth(s) - width; n > 0 {
		return ansi.TruncateLeft(s, n, "")
	}
	return s
}

func (b boardModel) footer(width int) []string {
	var lines []string
	help := "↑↓ scroll · / filter · Tab switch · q quit"
	if b.tab == agentsTab {
		help = "↑↓ pick · / filter · Tab switch · q quit · a approve · d deny · m message · u urgent · o PR · t timeline · r release"
	}
	if b.tab == tasksTab {
		help = "↑↓ pick · d finish · o PR · / filter · Tab switch · q quit"
		if b.tasks.sel < 0 && len(b.visibleTasks()) > 0 {
			lines = append(lines, "Pick a task with ↑ or ↓.")
		}
	}
	if b.tab == chatTab {
		help = "Tab complete @agent · Enter send · Esc leave"
	} else if len(b.lines) > 0 {
		return []string{"Timeline · " + clean(b.timelineFor) + " · ↑↓ scroll · Esc close"}
	} else if q := b.filters[b.tab]; b.filtering || q != "" {
		if b.filtering {
			help = "Enter apply · Esc clear"
			q += "▏"
		} else {
			help = "Esc clear · " + help
		}
		lines = append(lines, inputTail("/"+q, width))
	}
	if b.tab == agentsTab && b.sel < 0 {
		lines = append(lines, "Pick an agent with ↑ or ↓. The previous agent is no longer listed.")
	}
	if b.tab == tasksTab && b.tasks.confirm != nil {
		lines = append(lines, "Enter to finish · Esc cancels · "+clean(b.tasks.confirm.Title))
	} else if b.notice != "" {
		lines = append(lines, clean(b.notice))
	}
	if b.tab == chatTab {
		s := "> " + clean(b.chat) + "▏"
		lines = append(lines, inputTail(s, width))
	}
	return append(lines, styleDim.Render(help))
}

func (b boardModel) viewport() ([]string, int, int) {
	w, h := b.dimensions()
	text, focus := b.content(w)
	rows := strings.Split(strings.TrimRight(text, "\n"), "\n")
	room := max(0, h-1-len(b.footer(w)))
	return rows, room, focus
}

func (b *boardModel) move(delta int) {
	if b.tab == tasksTab {
		if n := len(b.visibleTasks()); n > 0 {
			b.tasks.sel = min(max(b.tasks.sel+delta, 0), n-1)
			b.notice = ""
		}
		return
	}
	if b.tab == agentsTab && len(b.lines) == 0 {
		n := len(b.agents())
		if n == 0 {
			return
		}
		b.sel = min(max(b.sel+delta, 0), n-1)
		b.notice = ""
		return
	}
	rows, room, _ := b.viewport()
	last := max(0, len(rows)-room)
	b.offset = min(max(0, min(b.offset, last)+delta), last)
}

func (b boardModel) screen(header string) string {
	w, h := b.dimensions()
	rows, room, focus := b.viewport()
	start := min(b.offset, max(0, len(rows)-room))
	if focus >= 0 {
		start = min(max(focus-room/2, 0), max(0, len(rows)-room))
	}
	out := []string{header}
	out = append(out, rows[start:min(start+room, len(rows))]...)
	out = append(out, b.footer(w)...)
	out = out[:min(h, len(out))]
	for i, line := range out {
		out[i] = ansi.Truncate(line, w, "…")
	}
	return strings.Join(out, "\n")
}

func (b boardModel) header(tabs, head []string, status string, width int) string {
	header := styleTitle.Render("Memro board") + "  " + strings.Join(head, "") + "  " + status
	if ansi.StringWidth(header) > width {
		header = fmt.Sprintf("%s  %s  %s", styleActive.Render(tabs[b.tab]), styleTitle.Render("Memro board"), status)
	}
	return header
}
