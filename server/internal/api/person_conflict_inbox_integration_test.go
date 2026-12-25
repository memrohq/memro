// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/memrohq/memro/server/internal/store"
)

func TestPersonConflictNoticeAppearsOnlyForInvolvedMembers(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	member := e.person("member", team)
	uninvolved := e.person("member", team)

	syncSession := func(person teammate, machine, session string) {
		t.Helper()
		code, body := e.do(nil, "", "POST", "/coordination/sync", j(map[string]any{
			"machine_id": machine,
			"leases":     []map[string]any{{"session": session, "resource": "agents/" + session, "repo_id": "repo-auth"}},
		}), bearer(person.key))
		e.must(200, code, body, "sync "+session)
	}
	syncSession(owner, "mac", "codex:alice")
	syncSession(member, "win", "claude-code:bob")
	syncSession(uninvolved, "linux", "gemini:carol")

	post := func(session, other string) bool {
		t.Helper()
		code, body := e.do(nil, "", "POST", "/coordination/conflict-notice", j(map[string]any{
			"session_id": session, "other_session": other, "resource": "memro/server/auth.go", "tool": "codex",
			"message": "codex:alice on mac, branch feature/auth, is also changing memro/server/auth.go. Coordinate or split the work.",
		}), bearer(owner.key))
		e.must(200, code, body, "cross-person conflict notice")
		var result struct {
			Notified bool `json:"notified"`
		}
		if err := json.Unmarshal(body, &result); err != nil {
			t.Fatal(err)
		}
		return result.Notified
	}
	if !post("codex:alice", "claude-code:bob") || post("claude-code:bob", "codex:alice") {
		t.Fatal("conflict notice must be delivered once, including when both sides report it")
	}
	code, body := e.do(nil, "", "GET", "/coordination/events", nil, bearer(owner.key))
	e.must(200, code, body, "team conflict event feed")
	if !strings.Contains(string(body), "person-conflict-notified") || !strings.Contains(string(body), "memro/server/auth.go") {
		t.Fatalf("team event feed did not publish the person conflict for chat consumers: %s", body)
	}

	inbox := func(person teammate) []store.InboxItem {
		t.Helper()
		code, body := e.do(nil, "", "GET", "/coordination/inbox", nil, bearer(person.key))
		e.must(200, code, body, "person inbox")
		var result struct {
			Items []store.InboxItem `json:"items"`
		}
		if err := json.Unmarshal(body, &result); err != nil {
			t.Fatal(err)
		}
		return result.Items
	}
	for _, tc := range []struct {
		person teammate
		other  string
	}{{owner, member.email}, {member, owner.email}} {
		var found *store.InboxItem
		for _, item := range inbox(tc.person) {
			if item.Kind == "person_conflict" {
				copy := item
				found = &copy
				break
			}
		}
		if found == nil || found.OtherPerson != tc.other || found.Resource != "memro/server/auth.go" || len(found.Suggestions) != 4 {
			t.Fatalf("%s conflict inbox = %+v", tc.person.email, found)
		}
	}

	var ownerNoticeID string
	for _, item := range inbox(owner) {
		if item.Kind == "person_conflict" {
			ownerNoticeID = item.ID
			break
		}
	}
	if ownerNoticeID == "" {
		t.Fatal("owner conflict notice missing before dismissal")
	}
	code, body = e.do(nil, "", "POST", "/coordination/inbox/"+ownerNoticeID+"/dismiss", nil, bearer(member.key))
	e.must(404, code, body, "non-recipient cannot dismiss a person notice")
	code, body = e.do(nil, "", "POST", "/coordination/inbox/"+ownerNoticeID+"/dismiss", nil, bearer(owner.key))
	e.must(204, code, body, "recipient dismisses a person notice")
	for _, item := range inbox(owner) {
		if item.Kind == "person_conflict" && item.ID == ownerNoticeID {
			t.Fatalf("dismissed notice still appears in owner inbox: %+v", item)
		}
	}
	if code, body := e.do(nil, "", "POST", "/coordination/inbox/"+ownerNoticeID+"/dismiss", nil, bearer(owner.key)); code != 404 {
		t.Fatalf("repeat dismissal status = %d body=%s, want 404", code, body)
	}
	for _, item := range inbox(uninvolved) {
		if item.Kind == "person_conflict" {
			t.Fatalf("uninvolved member received a person notice: %+v", item)
		}
	}
}
