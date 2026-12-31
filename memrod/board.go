// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

// memrod board: a live terminal view of the account's agents, the message
// feed and a chat line (#367). It reloads on each change the coordination
// stream reports, and polls every two seconds while the stream is down.

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"sort"
	"strings"
	"time"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
	"github.com/charmbracelet/x/ansi"
	"golang.org/x/term"
)

type boardAgent struct {
	Session, Machine, State, Task, Branch, Now, Repo string
	Files, SinceIdle                                 int
	Since                                            time.Time
	Held, PRs                                        []string // held file paths; PRs it opened, pushed or merged, newest first
	holds                                            []boardHold
	Quota                                            *boardQuota // the tool\'s usage limit, when it reports one (#296)
	Conflicts                                        []boardConflict
}

// boardQuota is a tool's usage limit as the hooks publish it (Codex today).
type boardQuota struct {
	UsedPercent   *float64 `json:"used_percent"`
	WindowMinutes float64  `json:"window_minutes"`
	ResetsAt      string   `json:"resets_at"`
}

// quotaLine says "85% of weekly limit used · resets in 2d", like memro agents.
func quotaLine(q *boardQuota, now time.Time) string {
	if q == nil || q.UsedPercent == nil {
		return ""
	}
	window := ""
	switch m := int(q.WindowMinutes); {
	case m == 10080:
		window = "weekly "
	case m == 1440:
		window = "daily "
	case m > 0 && m%60 == 0:
		window = fmt.Sprintf("%d-hour ", m/60)
	}
	line := fmt.Sprintf("%d%% of %slimit used", int(*q.UsedPercent+0.5), window)
	if *q.UsedPercent >= 100 {
		line += " (limit reached)"
	}
	if at, err := time.Parse(time.RFC3339, q.ResetsAt); err == nil && at.After(now) {
		h := int(math.Ceil(at.Sub(now).Hours())) // like the CLI's Math.ceil
		if h < 48 {
			line += fmt.Sprintf(" · resets in %dh", h)
		} else {
			line += fmt.Sprintf(" · resets in %dd", int(float64(h)/24+0.5))
		}
	}
	return line
}

// boardHold is one file hold, with what releasing it needs (the cloud takes the
// lease ID, the local coordinator the resource and session).
type boardHold struct{ LeaseID, Resource, Session string }

type boardConflict struct {
	With  string
	Files []string
}

type boardMessage struct {
	At         time.Time
	From, To   string
	Text       string
	FromPerson bool
}

type handoffCleanup struct {
	At    int64  `json:"at"`
	Count uint64 `json:"count"`
	Total uint64 `json:"total"`
}

func (c handoffCleanup) notice() string {
	if c.Count == 0 {
		return ""
	}
	return fmt.Sprintf("Expired handoffs %d on %s (%d total)", c.Count, time.UnixMilli(c.At).UTC().Format("2006-01-02"), c.Total)
}

type boardData struct {
	Cleanup  handoffCleanup
	Agents   []boardAgent
	Messages []boardMessage
	Inbox    []boardInboxItem // what's waiting on you (#293); empty on servers without it
}

type boardInboxItem struct {
	Kind        string `json:"kind"`
	Session     string `json:"session"`
	Machine     string `json:"machine"`
	Detail      string `json:"detail"`
	OtherPerson string `json:"other_person"`
	Resource    string `json:"resource"`
}

// parseBoard reads /coordination/active: agent status leases become rows, file
// holds count toward their holder, and inbox intents become the feed.
func parseBoard(raw []byte) (boardData, error) {
	var active struct {
		Cleanup handoffCleanup `json:"handoff_cleanup"`
		Claims  []struct {
			Resource  string          `json:"resource"`
			LeaseID   string          `json:"lease_id"`
			Session   string          `json:"session_id"`
			Machine   string          `json:"machine"`
			Heartbeat time.Time       `json:"heartbeat_at"`
			Status    json.RawMessage `json:"status"`
		} `json:"claims"`
		Intents []struct {
			Resource   string    `json:"resource"`
			From       string    `json:"session_id"`
			Text       string    `json:"intent"`
			Created    time.Time `json:"created_at"`
			FromPerson bool      `json:"from_person"`
		} `json:"intents"`
	}
	if err := json.Unmarshal(raw, &active); err != nil {
		return boardData{}, err
	}
	agents := map[string]*boardAgent{}
	files := map[string][]string{}
	holds := map[string][]boardHold{}
	for _, c := range active.Claims {
		if !strings.HasPrefix(c.Resource, "agents/") {
			files[c.Session] = append(files[c.Session], c.Resource)
			holds[c.Session] = append(holds[c.Session], boardHold{LeaseID: c.LeaseID, Resource: c.Resource, Session: c.Session})
			continue
		}
		var fields map[string]any
		_ = json.Unmarshal(c.Status, &fields)
		get := func(k string) string { v, _ := fields[k].(string); return v }
		a := boardAgent{Session: c.Session, Machine: cmp(get("machine"), c.Machine, "this account"), State: cmp(get("state"), "working"),
			Task: get("task"), Repo: get("repo"), Branch: get("branch"), Now: get("now"), Since: c.Heartbeat}
		if a.State == "done" {
			a.State = "idle"
		}
		if a.State == "waiting_for_you" || a.State == "waiting" {
			since, e1 := time.Parse(time.RFC3339Nano, get("state_since"))
			step, e2 := time.Parse(time.RFC3339Nano, get("now_at"))
			if e1 == nil && e2 == nil && step.After(since) {
				a.State = "working"
			}
		}
		var extra struct {
			Quota   *boardQuota `json:"quota"`
			Results struct {
				PRs []string `json:"prs"`
			} `json:"results"`
			Conflicts []struct {
				With  string `json:"with"`
				Files []struct {
					Path string `json:"path"`
				} `json:"files"`
			} `json:"conflicts"`
		}
		_ = json.Unmarshal(c.Status, &extra)
		a.PRs, a.Quota = extra.Results.PRs, extra.Quota
		for _, k := range extra.Conflicts {
			bc := boardConflict{With: k.With}
			for _, f := range k.Files {
				bc.Files = append(bc.Files, f.Path)
			}
			a.Conflicts = append(a.Conflicts, bc)
		}
		if prev := agents[c.Session]; prev == nil || a.Since.After(prev.Since) {
			agents[c.Session] = &a
		}
	}
	out := boardData{Cleanup: active.Cleanup}
	for session, a := range agents {
		a.Held, a.holds = files[session], holds[session]
		sort.Strings(a.Held)
		a.Files = len(a.Held)
		if a.State == "finished" || a.State == "stopped" || a.State == "crashed" {
			continue
		}
		out.Agents = append(out.Agents, *a)
	}
	// Waiting for you first, then by machine and session.
	rank := func(s string) int {
		if strings.HasPrefix(s, "waiting") {
			return 0
		}
		return 1
	}
	sort.Slice(out.Agents, func(i, j int) bool {
		a, b := out.Agents[i], out.Agents[j]
		if rank(a.State) != rank(b.State) {
			return rank(a.State) < rank(b.State)
		}
		if a.Machine != b.Machine {
			return a.Machine < b.Machine
		}
		return a.Session < b.Session
	})
	// A newer message is evidence of a queue, not proof of delivery.
	idle := map[string]*boardAgent{}
	for i := range out.Agents {
		a := &out.Agents[i]
		if a.State == "idle" && !a.Since.IsZero() {
			idle[a.Session] = a
		}
	}
	for _, m := range active.Intents {
		to, ok := strings.CutPrefix(m.Resource, "inbox/")
		if !ok {
			continue
		}
		if a := idle[to]; a != nil && m.Created.After(a.Since) {
			a.SinceIdle++
		}
		out.Messages = append(out.Messages, boardMessage{At: m.Created, From: m.From, To: to, Text: m.Text, FromPerson: m.FromPerson})
	}
	sort.Slice(out.Messages, func(i, j int) bool { return out.Messages[i].At.After(out.Messages[j].At) })
	return out, nil
}

// clean removes control characters: board text comes from other agents.
func clean(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || (r >= 0x7f && r < 0xa0) {
			return ' '
		}
		return r
	}, s)
}

func boardClip(s string, n int) string {
	s = clean(s)
	if n <= 1 || len([]rune(s)) <= n {
		return s
	}
	return string([]rune(s)[:n-1]) + "…"
}

var (
	styleTitle   = lipgloss.NewStyle().Bold(true)
	styleDim     = lipgloss.NewStyle().Faint(true)
	styleWaiting = lipgloss.NewStyle().Foreground(lipgloss.Color("214")).Bold(true)
	styleWorking = lipgloss.NewStyle().Foreground(lipgloss.Color("78"))
	styleTab     = lipgloss.NewStyle().Padding(0, 1)
	styleActive  = styleTab.Reverse(true)
)

func stateStyle(state string) lipgloss.Style {
	switch {
	case strings.HasPrefix(state, "waiting"):
		return styleWaiting
	case state == "working":
		return styleWorking
	}
	return styleDim
}

// renderAgents lists agents grouped by machine, one line each.
func renderAgents(agents []boardAgent, width, sel int) string {
	text, _ := agentRows(agents, width, sel)
	return text
}

// Record the cursor position while rendering. Machine names and other agent
// text can contain the same marker, so they cannot identify the selected row.
func agentRows(agents []boardAgent, width, sel int) (string, int) {
	focus := -1
	if len(agents) == 0 {
		return styleDim.Render("No agents are reporting. Run `npx memro-cli connect` on a machine."), focus
	}
	var b strings.Builder
	machine := ""
	for i, a := range agents {
		if a.Machine != machine {
			machine = a.Machine
			if b.Len() > 0 {
				b.WriteByte('\n')
			}
			b.WriteString(styleTitle.Render(boardClip(machine, width)) + "\n")
		}
		// Other agents write these: strip control characters before styling.
		detail := clean(cmp(a.Now, a.Task))
		if a.Branch != "" {
			detail = clean(a.Branch) + " · " + detail
		}
		held := ""
		if a.Files > 0 {
			held = fmt.Sprintf(" · %d file", a.Files)
			if a.Files > 1 {
				held += "s"
			}
		}
		state := fmt.Sprintf("%-15s", boardClip(strings.ReplaceAll(a.State, "_", " "), 15))
		mark := " "
		if i == sel {
			mark = "›"
			focus = strings.Count(b.String(), "\n")
		}
		quota := quotaLine(a.Quota, time.Now())
		line := fmt.Sprintf("%s %s %s  %s%s", mark, stateStyle(a.State).Render(state), boardClip(a.Session, 28), detail, held)
		// Fields are cleaned above (boardClip); the styled row is cut by visible
		// width, keeping its colour codes intact.
		b.WriteString(ansi.Truncate(line, width, "…") + "\n")
		if a.SinceIdle > 0 {
			word := "message"
			if a.SinceIdle > 1 {
				word = "messages"
			}
			b.WriteString(ansi.Truncate(fmt.Sprintf("    %d %s since idle · check the feed", a.SinceIdle, word), width, "…") + "\n")
		}
		if quota != "" { // its own line, so a long task can't push it off the screen
			if *a.Quota.UsedPercent >= 90 { // close to the limit: time to move the work
				quota = styleWaiting.Render(quota)
			}
			b.WriteString(ansi.Truncate("    "+quota, width, "…") + "\n")
		}
	}
	return b.String(), focus
}

// renderFiles lists every held file under the agent holding it.
func renderFiles(agents []boardAgent, width int) string {
	var b strings.Builder
	for _, a := range agents {
		if len(a.Held) == 0 {
			continue
		}
		b.WriteString(styleTitle.Render(boardClip(a.Session, width)) + styleDim.Render(" · "+clean(a.Machine)) + "\n")
		for _, f := range a.Held {
			b.WriteString("  " + boardClip(f, width-2) + "\n")
		}
	}
	if b.Len() == 0 {
		return styleDim.Render("No agent holds a file right now.")
	}
	return b.String()
}

// renderConflicts lists the overlaps Memro predicted for each agent.
func renderConflicts(agents []boardAgent, width int) string {
	var b strings.Builder
	for _, a := range agents {
		for _, c := range a.Conflicts {
			b.WriteString(styleWaiting.Render(boardClip(a.Session+" ↔ "+c.With, width)) + "\n")
			for _, f := range c.Files {
				b.WriteString("  " + boardClip(f, width-2) + "\n")
			}
		}
	}
	if b.Len() == 0 {
		return styleDim.Render("No predicted conflicts.")
	}
	return b.String()
}

// prToOpen is the selected agent's newest PR, only when it is a GitHub pull
// request link: the URL comes from another agent's status.
func prToOpen(a *boardAgent) string {
	if a == nil || len(a.PRs) == 0 {
		return ""
	}
	if u := a.PRs[0]; strings.HasPrefix(u, "https://github.com/") && strings.Contains(u, "/pull/") && !strings.ContainsAny(u, " \t\n\"'`;&|$<>") {
		return u
	}
	return ""
}

// newlyWaiting reports whether an agent started waiting for you since the last load.
func newlyWaiting(before, after []boardAgent) bool {
	was := map[string]bool{}
	for _, a := range before {
		if strings.HasPrefix(a.State, "waiting") {
			was[a.Session] = true
		}
	}
	for _, a := range after {
		if strings.HasPrefix(a.State, "waiting") && !was[a.Session] {
			return true
		}
	}
	return false
}

// renderFeed lists the newest messages first.
func renderFeed(messages []boardMessage, width, limit int) string {
	if len(messages) == 0 {
		return styleDim.Render("No messages in the last two hours.")
	}
	var b strings.Builder
	for i, m := range messages {
		if i == limit {
			break
		}
		from := m.From
		if m.FromPerson {
			from = "you (app)"
		}
		head := styleDim.Render(m.At.Local().Format("15:04")) + " " + boardClip(from, 24) + " → " + boardClip(m.To, 24)
		b.WriteString(head + "\n    " + boardClip(m.Text, width-4) + "\n")
	}
	return b.String()
}

// personToken is the signed-in person's session for api, as `memro login` or
// the desktop app saved it: approvals must come from a person, not a key.
func personToken(api string) string {
	if t := os.Getenv("MEMRO_HUMAN_SESSION_TOKEN"); t != "" {
		return t
	}
	for _, f := range []string{"session.json", "desktop-workspace-session.json"} {
		var s struct{ API, Token string }
		if b, err := os.ReadFile(memroDir(f)); err == nil && json.Unmarshal(b, &s) == nil &&
			s.Token != "" && strings.TrimRight(s.API, "/") == strings.TrimRight(api, "/") {
			return s.Token
		}
	}
	return ""
}

// parseChat reads "@agent message" from the chat line.
func parseChat(line string) (to, text string, ok bool) {
	line = strings.TrimSpace(line)
	if !strings.HasPrefix(line, "@") {
		return "", "", false
	}
	to, text, ok = strings.Cut(line[1:], " ")
	text = strings.TrimSpace(text)
	return to, text, ok && to != "" && text != ""
}

type boardModel struct {
	tasks       taskPanel
	filters     [boardTabs]string
	filtering   bool
	offset      int
	timelineFor string
	m           *memro
	data        boardData
	err         error
	tab         int
	sel         int
	width       int
	height      int
	chat        string
	notice      string
	updated     time.Time
	loaded      bool
	live        bool             // the coordination stream is connected
	notify      tea.Cmd          // optional desktop alert, run outside the update loop
	events      chan streamEvent // changes from the stream; nil in tests
	lines       []string         // the selected agent's timeline, after t
	confirm     string           // the session whose holds r will release on the next r
}

type boardLoaded struct {
	data boardData
	err  error
}
type boardTick struct{}
type timelineLoaded struct {
	session string
	lines   []string
	err     error
}
type released struct {
	session string
	n       int
	err     error
}

type chatSent struct {
	to  string
	err error
}

func (b boardModel) load() tea.Cmd {
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		var raw json.RawMessage
		if err := b.m.call(ctx, "/coordination/active", nil, "", &raw); err != nil {
			return boardLoaded{err: err}
		}
		d, err := parseBoard(raw)
		if err == nil {
			var inbox struct {
				Items []boardInboxItem `json:"items"`
			}
			// An older server has no inbox: the board still works without it.
			if b.m.call(ctx, "/coordination/inbox", nil, "", &inbox) == nil {
				d.Inbox = inbox.Items
			}
		}
		return boardLoaded{data: d, err: err}
	}
}

// renderInbox lists what's waiting on you, approvals first (the server's order).
func renderInbox(items []boardInboxItem, width int) string {
	if len(items) == 0 {
		return styleDim.Render("Nothing is waiting for you.")
	}
	label := map[string]string{"approval": "wants approval", "question": "is waiting for you", "person_conflict": "overlaps with",
		"conflict": "may conflict", "tests_failed": "has failing tests"}
	var b strings.Builder
	for _, it := range items {
		what := clean(cmp(label[it.Kind], it.Kind))
		if it.Kind == "person_conflict" && it.OtherPerson != "" {
			what += " " + clean(it.OtherPerson) + "'s agent"
		}
		head := stateStyle("waiting").Render(boardClip(it.Session, 32)) + " " + what
		if it.Machine != "" {
			head += styleDim.Render(" · " + clean(it.Machine))
		}
		b.WriteString(ansi.Truncate(head, width, "…") + "\n")
		if detail := cmp(it.Detail, it.Resource); detail != "" {
			b.WriteString("    " + boardClip(detail, width-4) + "\n")
		}
	}
	b.WriteString(styleDim.Render("\nApprove or deny on the Agents tab: pick the agent, then a or d."))
	return b.String()
}

func (b boardModel) Init() tea.Cmd { return tea.Batch(b.load(), b.watch()) }

// streamEvent says the stream reported a change (up) or dropped (not up).
type streamEvent struct{ up bool }

// watch waits for the next stream event; without a stream it does nothing.
func (b boardModel) watch() tea.Cmd {
	if b.events == nil {
		return nil
	}
	return func() tea.Msg { return <-b.events }
}

// streamChanges follows /coordination/stream and reports each ready or change
// event, reconnecting with backoff (2 s doubling to 30 s) until ctx ends.
func streamChanges(ctx context.Context, m *memro, out chan streamEvent) {
	send := func(e streamEvent) {
		select { // keep only the latest: one reload covers several changes
		case out <- e:
		default:
			select {
			case <-out:
			default:
			}
			select {
			case out <- e:
			default:
			}
		}
	}
	client := &http.Client{} // no timeout: the stream stays open
	wait := 2 * time.Second
	for ctx.Err() == nil {
		if followStream(ctx, client, m, func() { wait = 2 * time.Second; send(streamEvent{up: true}) }) {
			send(streamEvent{up: false})
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		wait = min(wait*2, 30*time.Second)
	}
}

// followStream reads one stream connection, calling changed on each event. It
// reports whether it was connected, so a drop can be shown.
func followStream(ctx context.Context, client *http.Client, m *memro, changed func()) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, m.api+"/coordination/stream", nil)
	if err != nil {
		return false
	}
	req.Header.Set("Authorization", "Bearer "+m.key)
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("X-Session-Id", "memrod-board")
	res, err := client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return false
	}
	lines := bufio.NewScanner(res.Body)
	connected := false
	for lines.Scan() {
		if line := lines.Text(); line == "event: ready" || line == "event: change" {
			connected = true
			changed()
		}
	}
	return connected
}

func (b boardModel) Update(msg tea.Msg) (tea.Model, tea.Cmd) {
	switch msg := msg.(type) {
	case tea.WindowSizeMsg:
		b.width, b.height = msg.Width, msg.Height
	case boardLoaded:
		alert := b.waitingAlert(msg)
		b.err = msg.err
		if msg.err == nil {
			b.refresh(msg.data)
			b.updated, b.loaded = time.Now(), true
		}
		// The stream reloads on every change; the tick is the fallback.
		every := 2 * time.Second
		if b.live {
			every = 15 * time.Second
		}
		tick := tea.Tick(every, func(time.Time) tea.Msg { return boardTick{} })
		load := b.loadTasks()
		return b, tea.Batch(tick, load, alert)
	case tasksLoaded:
		load := b.acceptTasks(msg)
		return b, load
	case taskFinished:
		b.tasks.finishing, b.tasks.discard = false, b.tasks.loading
		b.tasks.rows, b.tasks.sel = nil, -1
		if b.tab == tasksTab {
			b.notice = "Finished " + msg.id
			if msg.err != nil {
				b.notice = "Finish not confirmed. Check the refreshed task list."
			}
		}
		load := b.loadTasks()
		return b, load
	case streamEvent:
		b.live = msg.up
		if msg.up {
			return b, tea.Batch(b.load(), b.watch())
		}
		return b, b.watch()
	case boardTick:
		return b, b.load()
	case released:
		b.confirm = ""
		b.notice = fmt.Sprintf("Released %d file(s) from %s.", msg.n, msg.session)
		if msg.err != nil {
			b.notice = fmt.Sprintf("Released %d file(s) from %s, then: %v", msg.n, msg.session, msg.err)
		}
		return b, b.load()
	case timelineLoaded:
		selected := b.selected()
		if b.timelineFor != msg.session || b.tab != agentsTab || selected == nil || selected.Session != msg.session {
			return b, nil
		}
		b.lines = msg.lines
		if len(msg.lines) == 0 {
			b.closeTimeline()
		}
		if msg.err != nil {
			b.lines, b.notice = nil, "Couldn't load the timeline: "+msg.err.Error()
		} else if len(msg.lines) == 0 {
			b.notice = "No timeline entries for " + msg.session + "."
		}
	case chatSent:
		b.confirm = ""
		b.notice = "Sent to " + msg.to + "."
		if msg.err != nil {
			b.notice = "Couldn't send: " + msg.err.Error()
		}
	case tea.KeyMsg:
		if msg.Type == tea.KeyCtrlC {
			return b, tea.Quit
		}
		if b.tasks.confirm != nil && (msg.String() != "enter" || b.tooSmall()) {
			b.tasks.confirm, b.notice = nil, ""
			if msg.String() == "esc" {
				return b, nil
			}
		}
		if b.tooSmall() {
			if msg.String() == "q" && !b.filtering && b.tab != chatTab {
				return b, tea.Quit
			}
			return b, nil
		}
		if b.filtering {
			b.editFilter(msg)
			return b, nil
		}
		if b.tab == chatTab {
			switch msg.Type {
			case tea.KeyEsc:
				b.switchTab(agentsTab)
			case tea.KeyEnter:
				to, text, ok := parseChat(b.chat)
				if !ok {
					b.notice = "Type @agent and a message, for example: @codex:019b rebase onto main"
					return b, nil
				}
				b.chat = ""
				return b, b.send(to, text)
			case tea.KeyTab:
				if !b.completeChat() {
					b.switchTab(filesTab)
				}
			case tea.KeyShiftTab:
				b.switchTab(feedTab)
			default:
				b.chat = editBoardText(b.chat, msg)
				b.notice = ""
			}
			return b, nil
		}
		previousTab := b.tab
		key := msg.String()
		if b.timelineFor != "" && len(b.lines) == 0 {
			b.closeTimeline()
			if key == "esc" {
				return b, nil
			}
		}
		if key != "r" && b.confirm != "" {
			b.confirm, b.notice = "", ""
		}
		switch key {
		case "q":
			return b, tea.Quit
		case "tab":
			b.switchTab((b.tab + 1) % boardTabs)
		case "shift+tab":
			b.switchTab((b.tab + boardTabs - 1) % boardTabs)
		case "1", "2", "3", "4", "5", "6", "7":
			b.switchTab(int(key[0] - '1'))
		case "i":
			b.switchTab(inboxTab)
		case "esc":
			if b.timelineFor != "" {
				b.closeTimeline()
			} else {
				b.editFilter(msg)
			}
		case "/":
			b.closeTimeline()
			b.filtering, b.notice = true, ""
		case "up", "k":
			b.move(-1)
		case "down", "j":
			b.move(1)
		default:
			if b.tab == tasksTab {
				cmd := b.taskKey(key)
				return b, cmd
			}
			if b.tab != agentsTab || len(b.lines) > 0 {
				return b, nil
			}
			picked := b.selected()
			if picked == nil {
				return b, nil
			}
			return b.agentKey(key, picked)
		}
		if b.tab == tasksTab && previousTab != tasksTab {
			b.tasks.rows, b.tasks.sel, b.tasks.err = nil, 0, nil
			b.tasks.discard = b.tasks.loading
			load := b.loadTasks()
			return b, load
		}
	}
	return b, nil
}

func (b boardModel) agentKey(key string, picked *boardAgent) (tea.Model, tea.Cmd) {
	switch key {
	case "r":
		if len(picked.holds) == 0 {
			b.notice = picked.Session + " holds no files."
			break
		}
		if b.confirm != picked.Session {
			// Releasing someone's holds can let another agent overwrite their work: ask first.
			b.confirm = picked.Session
			b.notice = fmt.Sprintf("Release %d file(s) held by %s (%s)? Press r again to confirm.", len(picked.holds), picked.Session, picked.State)
			return b, nil
		}
		b.confirm = ""
		return b, b.release(picked.Session, picked.holds)
	case "o":
		if u := prToOpen(picked); u != "" {
			b.notice = "Opening " + u
			openURL(u)
		} else {
			b.notice = picked.Session + " has no pull request yet."
		}
	case "t":
		b.timelineFor, b.notice = picked.Session, ""
		return b, b.timeline(picked.Session)
	case "m", "u":
		if !validRecipient(picked.Session) {
			b.notice = "Invalid agent name."
			break
		}
		b.switchTab(chatTab)
		b.chat = "@" + picked.Session + " "
		if key == "u" {
			b.chat += "URGENT: "
		}
	case "a", "d":
		if !strings.HasPrefix(picked.State, "waiting") {
			b.notice = picked.Session + " isn't waiting for you."
			break
		}
		token := personToken(b.m.api)
		if token == "" {
			b.notice = "Sign in first: npx memro-cli login"
			break
		}
		// The exact words memrod accepts as yes and no, like memro approve/deny.
		return b, b.answer(token, picked.Session, map[string]string{"a": "yes", "d": "no"}[key])
	}
	return b, nil
}

func (b boardModel) answer(token, to, verdict string) tea.Cmd {
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		person := &memro{api: b.m.api, key: token, client: b.m.client}
		err := person.call(ctx, "/coordination/intent", map[string]any{"resource": "inbox/" + to, "intent": verdict, "session_id": "user", "ttl_seconds": 7200}, "cli-person", nil)
		return chatSent{to: to, err: err}
	}
}

// release frees an agent's file holds, as `memro release <file>` does.
func (b boardModel) release(session string, holds []boardHold) tea.Cmd {
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		n := 0
		for _, h := range holds {
			body := map[string]any{"lease_id": h.LeaseID, "resource": h.Resource, "session_id": h.Session, "status": "abandoned"}
			if err := b.m.call(ctx, "/coordination/release", body, h.Session, nil); err != nil {
				return released{session: session, n: n, err: err}
			}
			n++
		}
		return released{session: session, n: n}
	}
}

func (b boardModel) timeline(session string) tea.Cmd {
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		var out struct {
			Timeline []struct {
				At                              time.Time
				Kind, Outcome, Resource, Detail string
			} `json:"timeline"`
		}
		err := b.m.call(ctx, "/coordination/timeline?session="+url.QueryEscape(session)+"&limit=20", nil, "", &out)
		var lines []string
		for _, e := range out.Timeline {
			line := e.At.Local().Format("15:04") + "  " + e.Kind
			for _, part := range []string{e.Outcome, e.Resource} {
				if part != "" {
					line += " · " + part
				}
			}
			if e.Detail != "" {
				line += "  " + e.Detail
			}
			lines = append(lines, line)
		}
		return timelineLoaded{session: session, lines: lines, err: err}
	}
}

func (b boardModel) send(to, text string) tea.Cmd {
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		err := b.m.call(ctx, "/coordination/intent", map[string]any{"resource": "inbox/" + to, "intent": text, "session_id": "user", "ttl_seconds": 7200}, "", nil)
		return chatSent{to: to, err: err}
	}
}

func (b boardModel) View() string {
	width, _ := b.dimensions()
	if b.tooSmall() {
		return ansi.Truncate("Enlarge terminal · Ctrl+C quit", width, "…")
	}
	inbox := "6 Inbox"
	if n := len(b.data.Inbox); n > 0 {
		inbox = fmt.Sprintf("6 Inbox (%d)", n)
	}
	tabs := []string{"1 Agents", "2 Feed", "3 Chat", "4 Files", "5 Conflicts", inbox, "7 Tasks"}
	var head []string
	for i, t := range tabs {
		if i == b.tab {
			head = append(head, styleActive.Render(t))
		} else {
			head = append(head, styleTab.Render(t))
		}
	}
	mode := "polling"
	if b.live {
		mode = "live"
	}
	status := styleDim.Render(mode + " · updated " + b.updated.Format("15:04:05"))
	if note := b.data.Cleanup.notice(); note != "" {
		status = styleWaiting.Render(note) + " · " + status
	}
	if b.err != nil {
		status = styleWaiting.Render("can't reach Memro: " + boardClip(b.err.Error(), 60))
	}
	return b.screen(b.header(tabs, head, status, width))
}

// runBoard starts the live board, or prints the agents once when output isn't
// a terminal (a pipe, CI, NO_COLOR scripts).
func runBoard(ctx context.Context, m *memro, out io.Writer) error {
	if f, ok := out.(*os.File); !ok || !term.IsTerminal(int(f.Fd())) {
		ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		var raw json.RawMessage
		if err := m.call(ctx, "/coordination/active", nil, "", &raw); err != nil {
			return err
		}
		d, err := parseBoard(raw)
		if err != nil {
			return err
		}
		if note := d.Cleanup.notice(); note != "" {
			if _, err = fmt.Fprintln(out, note); err != nil {
				return err
			}
		}
		_, err = fmt.Fprint(out, renderAgents(d.Agents, 120, -1))
		return err
	}
	events := make(chan streamEvent, 1)
	streamCtx, stop := context.WithCancel(ctx)
	defer stop()
	go streamChanges(streamCtx, m, events)
	notify, stopNotify := boardNotification(streamCtx, runtime.GOOS, os.Getenv("MEMRO_BOARD_NOTIFY"))
	defer stopNotify()
	_, err := tea.NewProgram(boardModel{m: m, events: events, notify: notify}, tea.WithAltScreen(), tea.WithContext(ctx)).Run()
	return err
}

// openURL opens a checked link in the default browser, without a shell.
func openURL(u string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", u)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", u)
	default:
		cmd = exec.Command("xdg-open", u)
	}
	_ = cmd.Start()
}
