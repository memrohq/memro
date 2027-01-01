// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/store"
)

func TestAgentObservability(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	a, b := newAgent(t), newAgent(t)
	e.register(a)
	e.register(b)
	read := func(who agent, query string) store.AgentObservations {
		t.Helper()
		code, body := e.do(&who, "v2", "GET", "/observability/agent"+query, nil, nil)
		e.must(200, code, body, "agent metrics")
		var report store.AgentObservations
		if err := json.Unmarshal(body, &report); err != nil {
			t.Fatal(err)
		}
		for _, raw := range []string{a.id, b.id, "Quasar", "nonexistentword", "agent_id", "signature", "secret-client"} {
			if strings.Contains(string(body), raw) {
				t.Fatalf("unexpected details: %s", body)
			}
		}
		return report
	}
	if got := read(a, ""); got.Searches.MeanMS != nil || got.LastMatchAt != nil || got.Writes.Requests != 0 {
		t.Fatalf("new agent: %+v", got)
	}
	e.remember(a, "The project name is Quasar.", "")
	e.remember(a, "Quasar is our spacecraft.", "")
	for _, query := range []string{"Quasar", "nonexistentword", "Quasar"} {
		code, body := e.do(&a, "v2", "GET", "/search?mode=keyword&query="+query, nil, nil)
		e.must(200, code, body, "search")
		e.api.FlushRequestLog(ctx)
	}
	code, body := e.do(&a, "v2", "GET", "/search", nil, nil)
	e.must(400, code, body, "invalid search")
	e.api.FlushRequestLog(ctx)
	now := time.Now().UTC()
	// Simulate a pre-upgrade success and an older request outside seven days.
	if err := e.st.AddRequestCounts(ctx, []store.RequestCount{
		{Day: now, AgentID: a.id, Route: "GET /search", Client: "secret-client", Status: 200, Count: 1, LastAt: now},
		{Day: now.AddDate(0, 0, -8), AgentID: a.id, Route: "GET /search", Client: "secret-client", Status: 503, Count: 1, LastAt: now.AddDate(0, 0, -8)},
	}); err != nil {
		t.Fatal(err)
	}
	got := read(a, "")
	if got.WithResults != 2 || got.Empty != 1 || got.Unknown != 1 || got.LastMatchAt == nil ||
		got.Writes.Successes != 2 || got.Searches.Successes != 4 || got.Searches.ClientErrors != 1 ||
		got.Searches.ServerErrors != 0 || got.Searches.MeanMS == nil || got.Searches.Timed != 4 || got.Searches.Requests != 5 {
		t.Fatalf("incorrect outcomes: %+v", got)
	}
	if got := read(a, "?days=30"); got.Searches.ServerErrors != 1 {
		t.Fatalf("long window: %+v", got)
	}
	if got := read(b, "?agent_id="+a.id); got.Searches.Requests != 0 || got.Writes.Requests != 0 {
		t.Fatalf("identity leak: %+v", got)
	}
	code, body = e.do(&a, "v2", "GET", "/observability/agent?days=90", nil, nil)
	e.must(400, code, body, "invalid window")
}

func TestAdminActivation(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	_, staff := e.signIn("admin")
	e.makePlatformAdmin(staff)
	a, session := e.dashboardSession(uniqueEmail("activation"))
	code, body := e.do(nil, "", "GET", "/admin/activation", nil, bearer(session))
	e.must(403, code, body, "non-staff")
	code, body = e.do(nil, "", "GET", "/admin/activation?days=30", nil, bearer(staff))
	e.must(200, code, body, "staff")
	if strings.Contains(string(body), a.id) || strings.Contains(string(body), "@") {
		t.Fatal("account details in aggregate report")
	}

	// Use a fixed, disjoint cohort to keep parallel test signups out of this query.
	id, err := e.st.GetIdentity(ctx, a.id)
	if err != nil || id == nil {
		t.Fatalf("identity: %v", err)
	}
	base := time.Date(2004, 2, 1, 0, 0, 0, 0, time.UTC)
	if _, err = e.st.Pool.Exec(ctx, "UPDATE users SET created_at=$1 WHERE id=$2", base, id.UserID); err != nil {
		t.Fatal(err)
	}
	other := newAgent(t)
	if err = e.st.CreateIdentity(ctx, other.id, id.UserID, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = e.st.Pool.Exec(ctx, "UPDATE users SET created_at=now() WHERE id=$1", id.UserID) })
	add := func(agent, client, route string, hour int, match bool) {
		t.Helper()
		at := base.Add(time.Duration(hour) * time.Hour)
		row := store.RequestCount{AgentID: agent, Day: at, Route: route, Status: 200, Client: client, Count: 1, FirstObservedAt: &at, LastAt: at}
		if match {
			row.LastMatchAt = &at
			row.SearchSamples = 1
			row.SearchMatches = 1
		}
		if err := e.st.AddRequestCounts(ctx, []store.RequestCount{row}); err != nil {
			t.Fatal(err)
		}
	}
	read := func(days int) store.Activation {
		t.Helper()
		got, err := e.st.Activation(ctx, store.ObservationWindow{Start: base.Format(time.DateOnly), End: base.AddDate(0, 0, days).Format(time.DateOnly)})
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	add(a.id, "session · browser", "POST /memory", 1, false)
	if got := read(8); got.Signups != 1 || got.AgentActive != 0 {
		t.Fatalf("dashboard: %+v", got)
	}
	add(a.id, "api_key · test", "GET /search", 2, true)
	add(a.id, "api_key · test", "POST /memory", 3, false)
	add(other.id, "signature", "GET /search", 4, true)
	if got := read(8); got.Signups != 1 || got.Saved != 1 || got.MatchedAfterSave != 0 {
		t.Fatalf("unordered or cross-agent: %+v", got)
	}
	add(a.id, "api_key · test", "GET /search", 5, true)
	add(a.id, "api_key · test", "GET /search", 7*24+1, true)
	if got := read(7); got.Day7Eligible != 0 || got.Day7Active != 0 {
		t.Fatalf("partial day: %+v", got)
	}
	if got := read(8); got.Signups != 1 || got.AgentActive != 1 || got.Saved != 1 || got.MatchedAfterSave != 1 || got.Day7Eligible != 1 || got.Day7Active != 1 {
		t.Fatalf("cohort: %+v", got)
	}
}
