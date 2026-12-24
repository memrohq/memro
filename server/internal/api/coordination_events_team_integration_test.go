// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

func TestCoordinationEventsListUsesSelectedTeamScope(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	teamScope := "team:" + team.String()
	otherScope := "personal:another-user"
	events := []store.CoordinationEvent{
		{Session: "team-session", Tool: "Edit", Outcome: "warn", Resource: "repo/file.go"},
	}
	if err := e.st.AddCoordinationEvents(context.Background(), teamScope, "team-agent", events); err != nil {
		t.Fatal(err)
	}
	if err := e.st.AddCoordinationEvents(context.Background(), otherScope, "other-agent", []store.CoordinationEvent{
		{Session: "other-session", Tool: "Edit", Outcome: "deny", Resource: "repo/secret.go"},
	}); err != nil {
		t.Fatal(err)
	}

	status, body := humanTaskCall(e, owner.session, team, "GET", "/coordination/events?since="+time.Now().Add(-time.Hour).UTC().Format(time.RFC3339), nil)
	e.must(200, status, body, "list team coordination events")
	var response struct {
		Events []store.CoordinationEvent `json:"events"`
	}
	if err := json.Unmarshal(body, &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Events) != 1 || response.Events[0].Session != "team-session" {
		t.Fatalf("team events = %#v, want only team-session", response.Events)
	}
}
