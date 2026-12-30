// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

type logRow struct {
	route, client string
	status        int
	count         int64
}

func requestRows(t *testing.T, e *env, agentID string) []logRow {
	t.Helper()
	rows, err := e.st.Pool.Query(context.Background(),
		`SELECT route, status, client, count FROM request_log WHERE agent_id = $1 ORDER BY route, status`, agentID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []logRow
	for rows.Next() {
		var r logRow
		if err := rows.Scan(&r.route, &r.status, &r.client, &r.count); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

func count(rows []logRow, route string, status int) int64 {
	for _, r := range rows {
		if r.route == route && r.status == status {
			return r.count
		}
	}
	return 0
}

// The request log answers "what did this account do?" after a deploy: per
// route and status, how often, from which client. Nothing about the content.
func TestRequestLogCountsAnAgentsRequestsAcrossFlushes(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	a := newAgent(t)
	e.register(a)
	e.remember(a, "The staging database is in eu-west-1.", "")
	e.remember(a, "Deploys go out on Tuesdays.", "")
	code, body := e.do(&a, "v2", "POST", "/memory", j(map[string]any{"content": ""}), nil) // rejected: empty
	if code < 400 {
		t.Fatalf("an empty memory was accepted (%d %s)", code, body)
	}
	e.api.FlushRequestLog(ctx)

	rows := requestRows(t, e, a.id)
	if got := count(rows, "POST /memory", 200); got != 2 {
		t.Fatalf("POST /memory 200 counted %d, want 2: %+v", got, rows)
	}
	if got := count(rows, "POST /memory", code); got != 1 {
		t.Fatalf("POST /memory %d counted %d, want 1: %+v", code, got, rows)
	}
	for _, r := range rows {
		if r.client == "" || r.client[:9] != "signature" {
			t.Errorf("client %q should say how the request authenticated", r.client)
		}
	}

	// A later flush adds to the day's counts instead of replacing them.
	e.remember(a, "The cache is Redis.", "")
	e.api.FlushRequestLog(ctx)
	if got := count(requestRows(t, e, a.id), "POST /memory", 200); got != 3 {
		t.Fatalf("after a second flush POST /memory 200 = %d, want 3", got)
	}
	// Nothing left to write: a flush with no new requests changes nothing.
	e.api.FlushRequestLog(ctx)
	if got := count(requestRows(t, e, a.id), "POST /memory", 200); got != 3 {
		t.Fatalf("an empty flush changed the count to %d", got)
	}
}

func TestRequestLogSkipsUnknownAndDeletedAgents(t *testing.T) {
	e := setup(t)
	ctx := context.Background()

	// A request that fails authentication has no agent to count it against.
	stranger := newAgent(t) // never registered
	if code, _ := e.do(&stranger, "v2", "POST", "/memory", j(map[string]any{"content": "x"}), nil); code < 400 {
		t.Fatalf("an unregistered agent was let in (%d)", code)
	}
	e.api.FlushRequestLog(ctx)
	if rows := requestRows(t, e, stranger.id); len(rows) != 0 {
		t.Fatalf("an unauthenticated request was logged: %+v", rows)
	}

	// An agent deleted before the flush: its counts are dropped, the flush
	// still succeeds, and other agents' counts are written.
	gone, kept := newAgent(t), newAgent(t)
	e.register(gone)
	e.register(kept)
	e.remember(gone, "temporary", "")
	e.remember(kept, "permanent", "")
	if _, err := e.st.Pool.Exec(ctx, `DELETE FROM agent_identities WHERE id = $1`, gone.id); err != nil {
		t.Fatal(err)
	}
	e.api.FlushRequestLog(ctx)
	if rows := requestRows(t, e, gone.id); len(rows) != 0 {
		t.Fatalf("a deleted agent's requests were written: %+v", rows)
	}
	if got := count(requestRows(t, e, kept.id), "POST /memory", 200); got != 1 {
		t.Fatalf("the other agent's request was lost with the deleted one's (count %d)", got)
	}
}

func TestRequestLogPruneKeepsRecentDays(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	a := newAgent(t)
	e.register(a)
	now := time.Now().UTC()
	err := e.st.AddRequestCounts(ctx, []store.RequestCount{
		{Day: now.AddDate(0, 0, -100), AgentID: a.id, Route: "POST /search", Status: 200, Client: "api_key", Count: 4, LastAt: now.AddDate(0, 0, -100)},
		{Day: now.AddDate(0, 0, -89), AgentID: a.id, Route: "POST /memory", Status: 200, Client: "api_key", Count: 2, LastAt: now.AddDate(0, 0, -89)},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := e.st.PruneRequestLog(ctx, now.AddDate(0, 0, -90)); err != nil {
		t.Fatal(err)
	}
	rows := requestRows(t, e, a.id)
	if len(rows) != 1 || rows[0].route != "POST /memory" {
		t.Fatalf("prune should keep only the 89-day-old row, got %+v", rows)
	}
}
