// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package main

import (
	"strings"
	"testing"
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
	out := renderAgents(d.Agents, 120)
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
	if out := renderAgents(nil, 80); !strings.Contains(out, "npx memro-cli connect") {
		t.Fatalf("empty board = %q", out)
	}
}
