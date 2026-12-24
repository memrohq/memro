// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

func TestCoordinationTimelineAndMachineFreshness(t *testing.T) {
	e := setup(t)
	a, sessionToken := e.dashboardSession(fmt.Sprintf("timeline-%d@example.com", time.Now().UnixNano()))
	userID := mustUserID(t, e, a.id)
	scope := store.CoordinationScopeKey(uuid.Nil, &userID, a.id)
	ctx := context.Background()
	if err := e.st.AddCoordinationEvents(ctx, scope, a.id, []store.CoordinationEvent{{
		Session: "agent-session-a", Tool: "edit", Outcome: "deny", Resource: "memro/server/api.go", Detail: "claim required",
	}}); err != nil {
		t.Fatal(err)
	}
	if err := e.st.SetShareActivity(ctx, scope, true); err != nil {
		t.Fatal(err)
	}
	if _, err := e.st.AddActivity(ctx, scope, []store.Activity{{Session: "agent-session-a", Kind: "step", Text: "opened api.go"}}); err != nil {
		t.Fatal(err)
	}
	if err := e.st.ReplacePresence(ctx, scope, "machine-a", []store.Presence{{Session: "agent-session-a", Resource: "agents/agent-session-a"}}); err != nil {
		t.Fatal(err)
	}

	code, body := e.do(nil, "", "GET", "/coordination/timeline?session=agent-session-a", nil, bearer(sessionToken))
	e.must(200, code, body, "coordination timeline")
	var got struct {
		Session  string                   `json:"session"`
		Timeline []store.TimelineEntry    `json:"timeline"`
		Machines []store.MachineFreshness `json:"machines"`
	}
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	if got.Session != "agent-session-a" || len(got.Timeline) != 2 {
		t.Fatalf("timeline response = %s", body)
	}
	if got.Machines == nil || len(got.Machines) != 1 || got.Machines[0].Machine != "machine-a" || !got.Machines[0].Fresh {
		t.Fatalf("machine freshness response = %s", body)
	}
}
