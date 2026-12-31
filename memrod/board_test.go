// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"context"
	tea "github.com/charmbracelet/bubbletea"
	"time"

	"github.com/charmbracelet/lipgloss"
	"github.com/charmbracelet/x/ansi"
	"github.com/muesli/termenv"
	"regexp"
)

const boardFixture = `{
 "claims": [
  {"resource":"agents/codex:mac1","session_id":"codex:mac1","heartbeat_at":"2026-12-25T10:00:00Z",
   "status":{"state":"working","task":"Fix webhook routing","branch":"fix/jira","machine":"Mac","now":"running tests"}},
  {"resource":"memro/server/a.go","session_id":"codex:mac1"},
  {"resource":"memro/server/b.go","session_id":"codex:mac1"},
  {"resource":"agents/claude-code:win1","session_id":"claude-code:win1","heartbeat_at":"2026-12-25T10:01:00Z",
   "status":{"state":"waiting_for_you","task":"Approve the migration","machine":"Windows"}},
  {"resource":"agents/codex:old","session_id":"codex:old","status":{"state":"finished","machine":"Mac"}}
 ],
 "intents": [
  {"resource":"inbox/codex:mac1","session_id":"claude-code:win1","intent":"rebase onto main\u001b[2J","created_at":"2026-12-25T10:02:00Z"},
  {"resource":"inbox/claude-code:win1","session_id":"user","intent":"go ahead","created_at":"2026-12-25T10:03:00Z","from_person":true},
  {"resource":"agents/x","session_id":"x","intent":"not a message"}
 ]
}`

func TestParseBoardOrdersWaitingFirstAndCountsHolds(t *testing.T) {
	d, err := parseBoard([]byte(boardFixture))
	if err != nil {
		t.Fatal(err)
	}
	if len(d.Agents) != 2 {
		t.Fatalf("agents = %+v, want 2 (finished ones hidden)", d.Agents)
	}
	if d.Agents[0].Session != "claude-code:win1" || d.Agents[0].State != "waiting_for_you" {
		t.Fatalf("waiting agent not first: %+v", d.Agents[0])
	}
	if a := d.Agents[1]; a.Machine != "Mac" || a.Files != 2 || a.Now != "running tests" || a.Branch != "fix/jira" {
		t.Fatalf("working agent = %+v", a)
	}
	if len(d.Messages) != 2 || d.Messages[0].Text != "go ahead" || !d.Messages[0].FromPerson {
		t.Fatalf("messages = %+v, want newest first and only inbox ones", d.Messages)
	}
	out := renderAgents(d.Agents, 120, -1)
	for _, want := range []string{"Windows", "Mac", "claude-code:win1", "waiting for you", "fix/jira · running tests", "2 files"} {
		if !strings.Contains(out, want) {
			t.Fatalf("agents view missing %q:\n%s", want, out)
		}
	}
	if feed := renderFeed(d.Messages, 120, 10); strings.ContainsRune(feed, 0x1b) || !strings.Contains(feed, "you (app)") {
		t.Fatalf("feed leaked a control character or lost the sender:\n%q", feed)
	}
}

func TestParseChat(t *testing.T) {
	for _, tc := range []struct {
		line, to, text string
		ok             bool
	}{
		{"@codex:019b rebase onto main", "codex:019b", "rebase onto main", true},
		{"  @claude-code:1   stop  ", "claude-code:1", "stop", true},
		{"@codex:019b", "", "", false},
		{"rebase onto main", "", "", false},
		{"@ hello", "", "", false},
	} {
		to, text, ok := parseChat(tc.line)
		if ok != tc.ok || (ok && (to != tc.to || text != tc.text)) {
			t.Errorf("parseChat(%q) = %q, %q, %v", tc.line, to, text, ok)
		}
	}
}

func TestEmptyBoardSaysHowToConnect(t *testing.T) {
	if out := renderAgents(nil, 80, -1); !strings.Contains(out, "npx memro-cli connect") {
		t.Fatalf("empty board = %q", out)
	}
}

func TestBoardKeysAnswerTheWaitingAgentAsThePerson(t *testing.T) {
	var got struct{ auth, resource, intent string }
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		got.auth, got.resource, got.intent = r.Header.Get("Authorization"), body["resource"].(string), body["intent"].(string)
		w.Write([]byte("{}"))
	}))
	defer srv.Close()
	home := t.TempDir()
	t.Setenv("MEMRO_HOME", home)
	t.Setenv("MEMRO_HUMAN_SESSION_TOKEN", "")
	os.MkdirAll(filepath.Join(home, ".memro"), 0o700)
	os.WriteFile(filepath.Join(home, ".memro", "session.json"), []byte(`{"api":"`+srv.URL+`/","token":"person-1"}`), 0o600)

	b := boardModel{m: &memro{api: srv.URL, key: "agent-key", client: srv.Client()},
		data: boardData{Agents: []boardAgent{{Session: "claude-code:win", State: "waiting_for_you"}, {Session: "codex:mac", State: "working"}}}}
	press := func(b boardModel, k string) (boardModel, tea.Cmd) {
		m, cmd := b.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune(k)})
		return m.(boardModel), cmd
	}
	b2, cmd := press(b, "a")
	if cmd == nil {
		t.Fatalf("approve sent nothing: %q", b2.notice)
	}
	cmd()
	if got.auth != "Bearer person-1" || got.resource != "inbox/claude-code:win" || got.intent != "yes" {
		t.Fatalf("approve sent %+v", got)
	}
	b.sel = 1
	if b2, cmd := press(b, "d"); cmd != nil || !strings.Contains(b2.notice, "isn't waiting") {
		t.Fatalf("deny on a working agent: %q", b2.notice)
	}
	if b2, _ := press(b, "u"); b2.tab != 2 || b2.chat != "@codex:mac URGENT: " {
		t.Fatalf("urgent: tab %d chat %q", b2.tab, b2.chat)
	}
	os.Remove(filepath.Join(home, ".memro", "session.json"))
	b.sel = 0
	if b2, cmd := press(b, "a"); cmd != nil || !strings.Contains(b2.notice, "memro-cli login") {
		t.Fatalf("approve without a sign-in: %q", b2.notice)
	}
}

func TestBoardFilesConflictsAndPRs(t *testing.T) {
	d, err := parseBoard([]byte(`{"claims":[
  {"resource":"agents/codex:mac1","session_id":"codex:mac1","heartbeat_at":"2026-12-25T10:00:00Z",
   "status":{"state":"working","machine":"Mac","results":{"prs":["https://github.com/memrohq/memro/pull/411","https://github.com/memrohq/memro/pull/400"]},
             "conflicts":[{"with":"claude-code:win1","files":[{"path":"memro/server/a.go","lines":"3-9"}]}]}},
  {"resource":"memro/server/b.go","session_id":"codex:mac1"},
  {"resource":"memro/server/a.go","session_id":"codex:mac1"}]}`))
	if err != nil || len(d.Agents) != 1 {
		t.Fatalf("parse: %+v %v", d, err)
	}
	a := d.Agents[0]
	if a.Files != 2 || a.Held[0] != "memro/server/a.go" || len(a.Conflicts) != 1 || a.Conflicts[0].With != "claude-code:win1" {
		t.Fatalf("agent = %+v", a)
	}
	if out := renderFiles(d.Agents, 100); !strings.Contains(out, "memro/server/b.go") {
		t.Fatalf("files tab: %q", out)
	}
	if out := renderConflicts(d.Agents, 100); !strings.Contains(out, "codex:mac1 ↔ claude-code:win1") || !strings.Contains(out, "memro/server/a.go") {
		t.Fatalf("conflicts tab: %q", out)
	}
	if got := prToOpen(&a); got != "https://github.com/memrohq/memro/pull/411" {
		t.Fatalf("newest PR = %q", got)
	}
	for _, bad := range []string{"https://evil.example/pull/1", "https://github.com/x/y/pull/1;rm -rf", "javascript:alert(1)"} {
		if got := prToOpen(&boardAgent{PRs: []string{bad}}); got != "" {
			t.Fatalf("opened %q", bad)
		}
	}
	idle := []boardAgent{{Session: "s", State: "working"}}
	if !newlyWaiting(idle, []boardAgent{{Session: "s", State: "waiting_for_you"}}) || newlyWaiting([]boardAgent{{Session: "s", State: "waiting_for_you"}}, []boardAgent{{Session: "s", State: "waiting_for_you"}}) {
		t.Fatal("bell only when an agent starts waiting")
	}
}

func TestBoardFollowsTheStreamAndFallsBackToPolling(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/coordination/stream" || r.Header.Get("Authorization") != "Bearer k" {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Write([]byte("event: ready\ndata: {}\n\nevent: change\ndata: {}\n\n"))
	}))
	defer srv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := make(chan streamEvent, 1)
	go streamChanges(ctx, &memro{api: srv.URL, key: "k"}, events)

	sawUp, sawDown := false, false
	for deadline := time.After(5 * time.Second); !(sawUp && sawDown); {
		select {
		case e := <-events:
			sawUp, sawDown = sawUp || e.up, sawDown || (sawUp && !e.up)
		case <-deadline:
			t.Fatalf("stream events: up=%v down=%v", sawUp, sawDown)
		}
	}

	b := boardModel{events: events}
	m, cmd := b.Update(streamEvent{up: true})
	if !m.(boardModel).live || cmd == nil {
		t.Fatal("a stream change should mark the board live and reload")
	}
	m, _ = m.(boardModel).Update(streamEvent{up: false})
	if m.(boardModel).live {
		t.Fatal("a dropped stream should fall back to polling")
	}
	if v := m.(boardModel).View(); !strings.Contains(v, "polling") {
		t.Fatalf("header should say polling: %q", v)
	}
}

func TestBoardInboxTab(t *testing.T) {
	hasInbox := true
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/coordination/active":
			w.Write([]byte(`{"claims":[],"intents":[]}`))
		case "/coordination/inbox":
			if !hasInbox {
				http.NotFound(w, r)
				return
			}
			w.Write([]byte(`{"items":[{"kind":"approval","session":"claude-code:win","machine":"WIN-PC","detail":"Bash: npm test"},
				{"kind":"person_conflict","session":"codex:mac","other_person":"bob@example.com","detail":"Both change server/auth.go"},
				{"kind":"tests_failed","session":"gemini:linux","detail":"go test ./..."}]}`))
		}
	}))
	defer srv.Close()
	b := boardModel{m: &memro{api: srv.URL, key: "k", client: srv.Client()}}
	msg := b.load()().(boardLoaded)
	if msg.err != nil || len(msg.data.Inbox) != 3 {
		t.Fatalf("load = %+v", msg)
	}
	out := renderInbox(msg.data.Inbox, 120)
	for _, want := range []string{"claude-code:win wants approval", "Bash: npm test", "overlaps with bob@example.com's agent", "has failing tests"} {
		if !strings.Contains(out, want) {
			t.Fatalf("inbox missing %q:\n%s", want, out)
		}
	}
	b.data, b.tab = msg.data, 5
	if v := b.View(); !strings.Contains(v, "6 Inbox (3)") {
		t.Fatalf("tab label: %q", v)
	}
	hasInbox = false
	if msg := b.load()().(boardLoaded); msg.err != nil || len(msg.data.Inbox) != 0 {
		t.Fatalf("an older server without an inbox must still load: %+v", msg)
	}
	if !strings.Contains(renderInbox(nil, 80), "Nothing is waiting") {
		t.Fatal("empty inbox text")
	}
}

func TestBoardReleasesAnAgentsHoldsAfterConfirming(t *testing.T) {
	// Releases go to a local coordinator when one runs: never this machine's real one.
	t.Setenv("MEMRO_HOME", t.TempDir())
	var got []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/coordination/release" {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			got = append(got, body)
		}
		w.Write([]byte(`{"claims":[],"intents":[]}`))
	}))
	defer srv.Close()
	d, err := parseBoard([]byte(`{"claims":[
  {"resource":"agents/codex:gone","session_id":"codex:gone","status":{"state":"idle"}},
  {"resource":"memro/a.go","lease_id":"lease-1","session_id":"codex:gone"},
  {"resource":"memro/b.go","lease_id":"lease-2","session_id":"codex:gone"},
  {"resource":"agents/claude-code:free","session_id":"claude-code:free","status":{"state":"working"}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	b := boardModel{m: &memro{api: srv.URL, key: "k", client: srv.Client()}, data: d}
	for i, a := range b.data.Agents {
		if a.Session == "codex:gone" {
			b.sel = i
		}
	}
	press := func(b boardModel, k string) (boardModel, tea.Cmd) {
		m, cmd := b.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune(k)})
		return m.(boardModel), cmd
	}
	b, cmd := press(b, "r")
	if cmd != nil || !strings.Contains(b.notice, "Press r again") || len(got) != 0 {
		t.Fatalf("first r must only ask: %q, %d sent", b.notice, len(got))
	}
	if b2, _ := press(b, "j"); b2.confirm != "" {
		t.Fatal("another key cancels the confirmation")
	}
	b, cmd = press(b, "r")
	if cmd == nil {
		t.Fatal("second r should release")
	}
	msg := cmd().(released)
	if msg.err != nil || msg.n != 2 || len(got) != 2 || got[0]["lease_id"] != "lease-1" || got[0]["resource"] != "memro/a.go" ||
		got[0]["session_id"] != "codex:gone" || got[0]["status"] != "abandoned" {
		t.Fatalf("released %+v, sent %+v", msg, got)
	}
	for i, a := range b.data.Agents {
		if a.Session == "claude-code:free" {
			b.sel = i
		}
	}
	if b2, _ := press(b, "r"); !strings.Contains(b2.notice, "holds no files") {
		t.Fatalf("an agent with no holds: %q", b2.notice)
	}
}

func TestBoardShowsTheToolQuota(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	d, err := parseBoard([]byte(`{"claims":[{"resource":"agents/codex:mac","session_id":"codex:mac",
	  "status":{"state":"working","quota":{"used_percent":85.4,"window_minutes":10080,"resets_at":"2026-12-29T10:00:00Z"}}}]}`))
	if err != nil || len(d.Agents) != 1 || d.Agents[0].Quota == nil {
		t.Fatalf("parse: %+v %v", d, err)
	}
	if got := quotaLine(d.Agents[0].Quota, now); got != "85% of weekly limit used · resets in 4d" {
		t.Fatalf("quota line = %q", got)
	}
	full, day := 100.0, 30.0
	if got := quotaLine(&boardQuota{UsedPercent: &full, WindowMinutes: 300, ResetsAt: "2026-12-25T13:00:00Z"}, now); got != "100% of 5-hour limit used (limit reached) · resets in 3h" {
		t.Fatalf("full = %q", got)
	}
	if got := quotaLine(&boardQuota{UsedPercent: &day, WindowMinutes: 1440}, now); got != "30% of daily limit used" {
		t.Fatalf("daily = %q", got)
	}
	if quotaLine(nil, now) != "" || quotaLine(&boardQuota{}, now) != "" {
		t.Fatal("no quota, no line")
	}
	if out := renderAgents(d.Agents, 200, -1); !strings.Contains(out, "85% of weekly limit used") {
		t.Fatalf("agents tab: %q", out)
	}
}

func TestBoardRowsKeepColoursAndQuotaAndStripControlCharacters(t *testing.T) {
	used := 95.0
	agents := []boardAgent{{Session: "codex:mac", Machine: "Mac", State: "working",
		Task: strings.Repeat("long task ", 30) + "\x1b]0;evil\x07", Quota: &boardQuota{UsedPercent: &used, WindowMinutes: 10080}}}
	// Tests have no terminal, so lipgloss drops colour: force it on to check
	// the rows keep their escape codes (clipping used to break them into "[1m").
	saved := lipgloss.ColorProfile()
	lipgloss.SetColorProfile(termenv.TrueColor)
	defer lipgloss.SetColorProfile(saved)
	out := renderAgents(agents, 80, 0)
	if !strings.Contains(out, "\x1b[") || regexp.MustCompile(`(^|[^\x1b])\[[0-9;]*m`).MatchString(out) {
		t.Fatalf("colour codes lost or broken into text: %q", out)
	}
	if strings.Contains(out, "\x07") || strings.Contains(out, "]0;evil") {
		t.Fatalf("control characters from an agent's task reached the screen: %q", out)
	}
	if !strings.Contains(out, "95% of weekly limit used") {
		t.Fatalf("a long task pushed the quota off the screen: %q", out)
	}
	for _, line := range strings.Split(strings.TrimRight(out, "\n"), "\n") {
		if w := ansi.StringWidth(line); w > 80 {
			t.Fatalf("row wider than the terminal (%d): %q", w, line)
		}
	}
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	if got := quotaLine(&boardQuota{UsedPercent: &used, ResetsAt: now.Add(47*time.Hour + time.Second).Format(time.RFC3339)}, now); !strings.HasSuffix(got, "resets in 2d") {
		t.Fatalf("47h and 1s should round up to 48h, shown as 2d, like the CLI: %q", got)
	}
}

func TestBoardReportsLocalHandoffCleanup(t *testing.T) {
	data, err := parseBoard([]byte(`{"handoff_cleanup":{"at":86400000,"count":2,"total":8}}`))
	if err != nil {
		t.Fatal(err)
	}
	view := (boardModel{data: data}).View()
	if !strings.Contains(view, "Expired handoffs 2 on 1970-01-02 (8 total)") {
		t.Fatalf("missing cleanup notice: %s", view)
	}
}

func TestBoardNewActivitySupersedesWaiting(t *testing.T) {
	data, err := parseBoard([]byte(`{"claims":[
 {"resource":"agents/a","session_id":"a","status":{"state":"waiting_for_you","state_since":"2026-12-31T01:00:00Z","now_at":"2026-12-31T01:00:01Z"}},
 {"resource":"agents/b","session_id":"b","status":{"state":"done"}},
 {"resource":"agents/c","session_id":"c","status":{"state":"finished"}}]}`))
	if err != nil || len(data.Agents) != 2 || data.Agents[0].State != "working" || data.Agents[1].State != "idle" {
		t.Fatalf("%+v %v", data, err)
	}
}
