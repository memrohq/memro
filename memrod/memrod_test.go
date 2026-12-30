// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

// The test binary also plays the agent CLIs: MEMROD_FAKE=claude or codex.
func TestMain(m *testing.M) {
	switch os.Getenv("MEMROD_FAKE") {
	case "flood":
		fakeFlood()
	case "claude":
		fakeClaude()
	case "codex":
		fakeCodex()
	case "claude-question":
		fakeClaudeQuestion()
	case "codex-question":
		fakeCodexQuestion()
	case "claude-listen":
		fakeClaudeListen()
	case "task-dispatch":
		fakeTaskDispatchAgent()
	default:
		// Set once, not per test: a run's goroutines can outlive the test that started it.
		self, _ := os.Executable()
		// Fake agents must not depend on the CI host's current load.
		hostResources = func() (resources, error) { return resources{8192, 0, 8}, nil }
		claudeBin, codexBin, pollEvery = self, self, 10*time.Millisecond
		os.Exit(m.Run())
	}
	os.Exit(0)
}

// fakeTaskDispatchAgent asks a question for the first task, then writes one
// change after the task answer. Other tasks write a change without prompting.
func fakeTaskDispatchAgent() {
	next := lineReader()
	first := next()
	task := str(obj(first["message"])["content"])
	write := func() {
		_ = os.WriteFile("task-result.txt", []byte(task+"\n"), 0o600)
		emit(map[string]any{"type": "assistant", "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": "Done."}}}})
		emit(map[string]any{"type": "result", "subtype": "success"})
	}
	if strings.Contains(task, "Needs question") {
		emit(map[string]any{"type": "assistant", "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": "Should I use the standard package?"}}}})
		emit(map[string]any{"type": "result", "subtype": "success"})
		next() // the user's answer, forwarded as the next turn
	}
	write()
}

func lineReader() func() map[string]any {
	r := bufio.NewReader(os.Stdin)
	return func() map[string]any {
		line, err := r.ReadBytes('\n')
		if err != nil {
			os.Exit(0) // stdin closed: the run is over
		}
		var m map[string]any
		_ = json.Unmarshal(line, &m)
		return m
	}
}

func emit(v any) { b, _ := json.Marshal(v); fmt.Println(string(b)) }

// fakeClaude asks to run a command and to use one of Memro's tools, then
// reports what it was told.
func fakeClaude() {
	next := lineReader()
	next() // the task
	emit(map[string]any{"type": "control_request", "request_id": "r1", "request": map[string]any{"subtype": "can_use_tool", "tool_name": "Bash", "input": map[string]any{"command": "curl x"}}})
	emit(map[string]any{"type": "control_request", "request_id": "r2", "request": map[string]any{"subtype": "can_use_tool", "tool_name": "mcp__memro__recall", "input": map[string]any{"query": "q"}}})
	got := map[string]string{}
	for range 2 {
		r := obj(next()["response"])
		got[str(r["request_id"])] = str(obj(r["response"])["behavior"])
	}
	emit(map[string]any{"type": "assistant", "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": "bash=" + got["r1"] + " memro=" + got["r2"]}}}})
	emit(map[string]any{"type": "result", "subtype": "success"})
	for {
		next() // until stdin closes
	}
}

// fakeClaudeQuestion ends its first turn on a question, then reports the reply.
func fakeClaudeQuestion() {
	next := lineReader()
	say := func(text string) {
		emit(map[string]any{"type": "assistant", "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}}})
		emit(map[string]any{"type": "result", "subtype": "success"})
	}
	next()
	say("I looked at the schema.\n\nShould I use **Postgres or SQLite**?")
	say("using " + str(obj(next()["message"])["content"]))
	for {
		next()
	}
}

// fakeClaudeListen finishes its task, then reports each message it is sent.
func fakeClaudeListen() {
	next := lineReader()
	say := func(text string) {
		emit(map[string]any{"type": "assistant", "message": map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}}})
		emit(map[string]any{"type": "result", "subtype": "success"})
	}
	next()
	say("Done.")
	for {
		say("got: " + str(obj(next()["message"])["content"]))
	}
}

// fakeCodexQuestion does the same over app-server: a question, then the reply.
func fakeCodexQuestion() {
	next := lineReader()
	turns := 0
	for {
		m := next()
		switch m["method"] {
		case "initialize", "turn/start":
			emit(map[string]any{"id": m["id"], "result": map[string]any{}})
			if m["method"] == "initialize" {
				continue
			}
			text := "Postgres or SQLite?"
			if turns++; turns > 1 {
				input, _ := obj(m["params"])["input"].([]any)
				text = "using " + str(obj(input[0])["text"])
			}
			emit(map[string]any{"method": "item/completed", "params": map[string]any{"item": map[string]any{"type": "agentMessage", "text": text}}})
			emit(map[string]any{"method": "turn/completed", "params": map[string]any{}})
		case "thread/start":
			emit(map[string]any{"id": m["id"], "result": map[string]any{"thread": map[string]any{"id": "0123456789ab"}}})
		}
	}
}

// fakeCodex starts a thread, asks for a command, a Memro tool call and an
// unsupported request, then reports the answers and completes the turn.
func fakeCodex() {
	next := lineReader()
	for {
		m := next()
		switch m["method"] {
		case "initialize":
			emit(map[string]any{"id": m["id"], "result": map[string]any{}})
		case "thread/start":
			emit(map[string]any{"id": m["id"], "result": map[string]any{"thread": map[string]any{"id": "0123456789ab"}}})
		case "turn/start":
			emit(map[string]any{"id": m["id"], "result": map[string]any{}})
			emit(map[string]any{"id": 100, "method": "item/commandExecution/requestApproval", "params": map[string]any{"command": "curl x"}})
			emit(map[string]any{"id": 101, "method": "mcpServer/elicitation/request", "params": map[string]any{"serverName": "memro", "_meta": map[string]any{"tool_name": "remember"}}})
			emit(map[string]any{"id": 102, "method": "item/tool/requestUserInput", "params": map[string]any{}})
			got := map[float64]string{}
			for range 3 {
				r := next()
				res := obj(r["result"])
				got[r["id"].(float64)] = cmp(str(res["decision"]), str(res["action"]), fmt.Sprint(obj(r["error"])["code"]))
			}
			text := fmt.Sprintf("cmd=%s mcp=%s other=%s", got[100], got[101], got[102])
			emit(map[string]any{"method": "item/completed", "params": map[string]any{"item": map[string]any{"type": "agentMessage", "text": text}}})
			emit(map[string]any{"method": "turn/completed", "params": map[string]any{}})
		}
	}
}

// fakeMemro records status claims and answers the first poll for messages with reply.
type fakeMemro struct {
	mu       sync.Mutex
	statuses []string
	released bool
	reply    string
	share    bool           // the account shares agent activity
	activity []activityLine // what memrod sent
}

func (f *fakeMemro) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	switch r.URL.Path {
	case "/coordination/claim":
		f.statuses = append(f.statuses, str(body["intent"]))
		_, _ = w.Write([]byte(`{"granted":true}`))
	case "/coordination/release":
		f.released = true
		_, _ = w.Write([]byte(`{}`))
	case "/coordination/settings":
		_ = json.NewEncoder(w).Encode(map[string]any{"share_activity": f.share})
	case "/coordination/activity":
		if !f.share {
			http.Error(w, "not shared", http.StatusForbidden)
			return
		}
		b, _ := json.Marshal(body["activity"])
		var lines []activityLine
		_ = json.Unmarshal(b, &lines)
		f.activity = append(f.activity, lines...)
		w.WriteHeader(http.StatusNoContent)
	case "/coordination/active":
		session := r.Header.Get("X-Session-Id")
		// An agent's "yes" comes first and must not count; only the person's reply does.
		intents := []any{map[string]any{"id": "m0", "resource": "inbox/" + session, "intent": "yes", "session_id": "codex:evil", "from_person": false}}
		if f.reply != "" {
			intents = append(intents, map[string]any{"id": "m1", "resource": "inbox/" + session, "intent": f.reply, "session_id": "user", "from_person": true})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"claims": []any{}, "intents": intents})
	default:
		http.NotFound(w, r)
	}
}

// setup isolates HOME, points memrod at a fake Memro and the fake agents, and
// returns a git repo to run in.
func setup(t *testing.T, reply string) (*fakeMemro, string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("MEMRO_HOME", home)
	f := &fakeMemro{reply: reply}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	t.Setenv("MEMRO_API_URL", srv.URL)
	t.Setenv("MEMRO_API_KEY", "k")
	t.Setenv("MEMROD_FAKE", "")
	repo := filepath.Join(home, "shop")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{{"init", "-q"}, {"remote", "add", "origin", "git@github.com:acme/shop.git"}, {"-c", "user.email=a@b", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"}} {
		if out, err := exec.Command("git", append([]string{"-C", repo}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s", args, out)
		}
	}
	t.Chdir(repo)
	return f, repo
}

func TestSavedKeyOnlyGoesToItsServer(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("MEMRO_HOME", home)
	t.Setenv("MEMRO_API_KEY", "")
	if err := os.MkdirAll(filepath.Join(home, ".memro"), 0o700); err != nil {
		t.Fatal(err)
	}
	creds := `{"api_url":"https://api.memro.co","api_key":"saved"}`
	if err := os.WriteFile(filepath.Join(home, ".memro", "credentials.json"), []byte(creds), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MEMRO_API_URL", "https://other.example.com")
	if m, err := loadConfig(); err == nil {
		t.Fatalf("the saved key would go to %s", m.api)
	}
	t.Setenv("MEMRO_API_KEY", "mine")
	if m, err := loadConfig(); err != nil || m.api != "https://other.example.com" || m.key != "mine" {
		t.Fatalf("got %+v, %v", m, err)
	}
	t.Setenv("MEMRO_API_KEY", "")
	t.Setenv("MEMRO_API_URL", "https://api.memro.co/")
	if m, err := loadConfig(); err != nil || m.key != "saved" {
		t.Fatalf("got %+v, %v", m, err)
	}
}

func TestClaudeRunAsksThroughMemro(t *testing.T) {
	f, _ := setup(t, "yes")
	t.Setenv("MEMROD_FAKE", "claude") // inherited by the fake CLI only
	var out bytes.Buffer
	if err := run(context.Background(), runOptions{agent: "claude", task: "fetch the page"}, nil, &out); err != nil {
		t.Fatalf("run: %v\n%s", err, out.String())
	}
	s := out.String()
	if !strings.Contains(s, "bash=allow memro=allow") {
		t.Fatalf("the agent wasn't allowed both:\n%s", s)
	}
	if !strings.Contains(s, "answered from user: yes") || strings.Count(s, "Allow?") != 1 {
		t.Fatalf("expected one prompt (Memro's own tool doesn't ask), answered from Memro:\n%s", s)
	}
	wt := regexp.MustCompile(`Worktree: (\S+)`).FindStringSubmatch(s)
	if wt == nil || !strings.HasPrefix(wt[1], filepath.Join(os.Getenv("HOME"), ".memro", "worktrees", "shop-fetch-the-page-")) {
		t.Fatalf("worktree: %v", wt)
	}
	if git(wt[1], "branch", "--show-current") != "memro/"+strings.TrimPrefix(filepath.Base(wt[1]), "shop-") {
		t.Fatalf("branch: %s", git(wt[1], "branch", "--show-current"))
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.statuses) != 2 || !strings.HasPrefix(f.statuses[0], "waiting for you · shop — Approve: Bash curl x [") ||
		!strings.Contains(f.statuses[0], "[memro-branch:memro%2Ffetch-the-page-") ||
		!strings.HasPrefix(f.statuses[1], "working · shop — fetch the page [") || !strings.Contains(f.statuses[1], "[memro-branch:memro%2Ffetch-the-page-") || !f.released {
		t.Fatalf("statuses = %q, released = %v", f.statuses, f.released)
	}
}

func TestRuntimeStatusReportsChangedPaths(t *testing.T) {
	_, repo := setup(t, "")
	if out, err := exec.Command("git", "checkout", "-qb", "feat/runtime-status").CombinedOutput(); err != nil {
		t.Fatalf("branch: %s", out)
	}
	file := filepath.Join(repo, "src", "workspace.go")
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte("package workspace\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	branch, paths := branchMetadata(repo)
	if branch != "feat/runtime-status" || len(paths) != 1 || paths[0] != "shop/src/workspace.go" {
		t.Fatalf("branchMetadata = %q, %v", branch, paths)
	}
	tags := strings.Join(statusTags(repo), " ")
	if !strings.Contains(tags, "memro-branch:feat%2Fruntime-status") || !strings.Contains(tags, "memro-files:shop%2Fsrc%2Fworkspace.go") {
		t.Fatalf("status tags = %q", tags)
	}
	if got := taskOf("Fix this using token=abc1234567890123456789"); got != "Fix this using token=[redacted]" {
		t.Fatalf("taskOf leaked or mangled a credential: %q", got)
	}
}

func TestCodexRunDeniesWithTheUsersInstruction(t *testing.T) {
	_, _ = setup(t, "no, use the cached copy")
	t.Setenv("MEMROD_FAKE", "codex")
	var out bytes.Buffer
	done := make(chan error, 1)
	go func() {
		done <- run(context.Background(), runOptions{agent: "codex", task: "fetch", here: true}, nil, &out)
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("run: %v\n%s", err, out.String())
		}
	case <-time.After(20 * time.Second):
		t.Fatalf("codex run didn't finish:\n%s", out.String())
	}
	if s := out.String(); !strings.Contains(s, "cmd=decline mcp=accept other=-32601") || !strings.Contains(s, "Session codex:01234567") {
		t.Fatalf("output:\n%s", s)
	}
}

func TestTerminalAnswerAndMessagesMarkedSeen(t *testing.T) {
	_, _ = setup(t, "from the phone")
	m, _ := loadConfig()
	lines := make(chan string, 3)
	lines <- "stray line typed while the agent worked"
	drain(lines) // as ask does when a prompt opens
	lines <- ""  // a bare Enter isn't an answer
	lines <- "no, use pnpm"
	if r := waitForReply(context.Background(), m, "s", lines, &bytes.Buffer{}, false); r != "no, use pnpm" {
		t.Fatalf("terminal reply = %q", r)
	}
	// A message is delivered once: the hook reads the same seen file.
	first, _ := m.answers(context.Background(), "claude-code:aa", false)
	again, _ := m.answers(context.Background(), "claude-code:aa", false)
	if len(first) != 1 || first[0].ID != "m1" || len(again) != 0 {
		t.Fatalf("answers = %v then %v", first, again)
	}
	// The agent's message stays unseen, for the hook to deliver as an ordinary message.
	b, _ := os.ReadFile(filepath.Join(os.Getenv("HOME"), ".memro", "hooks", "seen-claude-code_aa.json"))
	if strings.Contains(string(b), "m0") {
		t.Fatalf("an agent's message was marked seen: %s", b)
	}
	if _, err := os.Stat(filepath.Join(os.Getenv("HOME"), ".memro", "hooks", "seen-claude-code_aa.json")); err != nil {
		t.Fatal(err)
	}
}

func TestAQuestionWaitsForTheReplyAndPassesItOn(t *testing.T) {
	for _, agent := range []string{"claude", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f, _ := setup(t, "SQLite, it's a demo")
			t.Setenv("MEMROD_FAKE", agent+"-question")
			var out bytes.Buffer
			done := make(chan error, 1)
			go func() {
				done <- run(context.Background(), runOptions{agent: agent, task: "add a database", here: true}, nil, &out)
			}()
			select {
			case err := <-done:
				if err != nil {
					t.Fatalf("run: %v\n%s", err, out.String())
				}
			case <-time.After(20 * time.Second):
				t.Fatalf("run didn't finish:\n%s", out.String())
			}
			if s := out.String(); !strings.Contains(s, "using SQLite, it's a demo") || !strings.Contains(s, "Reply to continue") {
				t.Fatalf("output:\n%s", s)
			}
			f.mu.Lock()
			defer f.mu.Unlock()
			if len(f.statuses) == 0 || !strings.Contains(f.statuses[0], "waiting for you · shop — Question: ") || !strings.Contains(f.statuses[0], "Postgres or SQLite") {
				t.Fatalf("statuses = %q", f.statuses)
			}
		})
	}
}

// syncBuffer is a bytes.Buffer a test can read while a run writes to it.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *syncBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

func TestListenTakesTheNextMessageFromAnyAgent(t *testing.T) {
	f, _ := setup(t, "") // the inbox holds only codex:evil's "yes"
	t.Setenv("MEMROD_FAKE", "claude-listen")
	out := &syncBuffer{} // read while the run writes
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- run(ctx, runOptions{agent: "claude", task: "fix it", here: true, listen: true}, nil, out)
	}()
	deadline := time.After(20 * time.Second)
	for !strings.Contains(out.String(), "got: ") {
		select {
		case err := <-done:
			t.Fatalf("run ended without listening: %v\n%s", err, out.String())
		case <-deadline:
			t.Fatalf("no message reached the idle agent:\n%s", out.String())
		case <-time.After(10 * time.Millisecond):
		}
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("run did not stop after cancellation")
	}
	s := out.String()
	if !strings.Contains(s, "Listening for messages") || !strings.Contains(s, "message from codex:evil: yes") ||
		!strings.Contains(s, "got: Message from codex:evil via Memro") || !strings.Contains(s, "not from the user") {
		t.Fatalf("output:\n%s", s)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.statuses) == 0 || !strings.HasPrefix(f.statuses[0], "idle · shop — fix it [") {
		t.Fatalf("statuses = %q", f.statuses)
	}
}

func TestActivityIsSentOnlyWhenTheAccountSharesIt(t *testing.T) {
	for _, share := range []bool{true, false} {
		f, _ := setup(t, "yes")
		f.share = share
		t.Setenv("MEMROD_FAKE", "claude")
		var out bytes.Buffer
		if err := run(context.Background(), runOptions{agent: "claude", task: "fetch", here: true}, nil, &out); err != nil {
			t.Fatalf("run: %v\n%s", err, out.String())
		}
		f.mu.Lock()
		got := f.activity
		f.mu.Unlock()
		if !share {
			if len(got) != 0 || strings.Contains(out.String(), "Sharing this agent") {
				t.Fatalf("sharing off, yet sent %+v", got)
			}
			continue
		}
		if len(got) != 1 || got[0].Kind != "message" || got[0].Text != "bash=allow memro=allow" || !strings.HasPrefix(got[0].Session, "claude-code:") {
			t.Fatalf("activity = %+v", got)
		}
	}
}

func TestTheStatusIsRenewedWhileTheRunLives(t *testing.T) {
	f, _ := setup(t, "") // nobody answers the prompt
	statusEvery = 30 * time.Millisecond
	defer func() { statusEvery = 10 * time.Minute }()
	t.Setenv("MEMROD_FAKE", "claude")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- run(ctx, runOptions{agent: "claude", task: "fetch", here: true}, nil, &bytes.Buffer{}) }()
	renewed := func() int {
		f.mu.Lock()
		defer f.mu.Unlock()
		n := 0
		for _, s := range f.statuses {
			if strings.HasPrefix(s, "waiting for you · shop — Approve: Bash curl x") {
				n++
			}
		}
		return n
	}
	// Wait for the renewals rather than a fixed time: starting the fake agent is slow on CI.
	for deadline := time.Now().Add(15 * time.Second); renewed() < 3 && time.Now().Before(deadline); {
		time.Sleep(20 * time.Millisecond)
	}
	cancel() // Ctrl-C while the prompt waits
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("run did not stop after cancellation")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if n := len(f.statuses); n < 3 || !f.released {
		t.Fatalf("waiting status sent %d times (want it renewed), released = %v: %q", n, f.released, f.statuses)
	}
}

func TestAnswersAndNames(t *testing.T) {
	for s, want := range map[string]bool{"Done. Added tests.": false, "Which one?": true, "Pick one:\n\nShould I use **A or B?**": true, "Done (any questions?)": true, "": false} {
		if asksUser(s) != want {
			t.Errorf("asksUser(%q) = %v", s, !want)
		}
	}
	for _, s := range []string{"y", "Yes", "ok", "approve", "go ahead", "yes!"} {
		if !parseAnswer(s).allow {
			t.Errorf("%q should allow", s)
		}
	}
	for s, want := range map[string]string{"no": "The user denied this.", "stop.": "The user denied this.", "yes but only src": "The user denied this and said: yes but only src"} {
		if a := parseAnswer(s); a.allow || a.message != want {
			t.Errorf("%q = %+v", s, a)
		}
	}
	if s := slugOf("Fix the login bug in auth.js, then add tests"); !regexp.MustCompile(`^fix-the-login-bug-in-auth-js-the-[0-9a-f]{4}$`).MatchString(s) {
		t.Errorf("slug = %s", s)
	}
	if s := slugOf("!!!"); !regexp.MustCompile(`^task-[0-9a-f]{4}$`).MatchString(s) {
		t.Errorf("slug = %s", s)
	}
	if d := describe("Bash", map[string]any{"command": "npm   install\nleft-pad"}); d != "Bash npm install left-pad" {
		t.Errorf("describe = %q", d)
	}
	if d := describe("Bash", map[string]any{"command": strings.Repeat("x", 300)}); len([]rune(d)) != 120 {
		t.Errorf("describe is %d runes", len([]rune(d)))
	}
	if task := taskOf("\n  Add   coupons\nmore"); task != "Add coupons" {
		t.Errorf("taskOf = %q", task)
	}
}

func TestParseArgs(t *testing.T) {
	if o, err := parseArgs([]string{"run", "claude", "--listen", "fix", "it"}); err != nil || !o.listen || o.task != "fix it" {
		t.Fatalf("--listen: %+v %v", o, err)
	}
	o, err := parseArgs([]string{"run", "codex", "add", "tests", "--here", "--", "--model", "o3", "--here"})
	if err != nil || o.agent != "codex" || o.task != "add tests" || !o.here || strings.Join(o.extra, " ") != "--model o3 --here" {
		t.Fatalf("%+v %v", o, err)
	}
	if _, err := parseArgs([]string{"run", "gpt", "x"}); err == nil {
		t.Fatal("unknown agent accepted")
	}
}

func TestLocateNamesFilesLikeTheHook(t *testing.T) {
	_, repo := setup(t, "")
	_ = os.MkdirAll(filepath.Join(repo, "src"), 0o755)
	res, checkout := locate("src/cart.js", repo)
	host, _ := os.Hostname()
	if res != "shop/src/cart.js" || !strings.HasSuffix(checkout, "@"+host) {
		t.Fatalf("locate = %s %s", res, checkout)
	}
	if repoOf(filepath.Join(repo, "src")) != "shop" {
		t.Fatalf("repoOf = %s", repoOf(repo))
	}
	// Without a remote, a worktree still names the repo, not its own folder.
	if out, err := exec.Command("git", "-C", repo, "remote", "remove", "origin").CombinedOutput(); err != nil {
		t.Fatalf("%s", out)
	}
	wt := filepath.Join(t.TempDir(), "fix-login-ab12")
	if out, err := exec.Command("git", "-C", repo, "worktree", "add", "-q", wt).CombinedOutput(); err != nil {
		t.Fatalf("%s", out)
	}
	if got := repoOf(wt); got != "shop" {
		t.Fatalf("worktree without a remote: repoOf = %s", got)
	}
	if dir := t.TempDir(); repoOf(dir) != filepath.ToSlash(dir) {
		t.Fatalf("outside git: %s", repoOf(dir))
	}
}
