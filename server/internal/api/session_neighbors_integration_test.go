// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
)

func TestSessionNeighborsUseVisibleTurnOrder(t *testing.T) {
	for _, batch := range []bool{true, false} {
		name := "interleaved projects"
		if batch {
			name = "same batch"
		}
		t.Run(name, func(t *testing.T) {
			e := setup(t)
			a := newAgent(t)
			e.register(a)
			session := uuid.NewString()
			turn := func(content, project string) map[string]any {
				return map[string]any{"content": content, "project_id": project, "session_id": session, "memory_type": "episodic"}
			}
			before, hit, after := "I prefer a rooftop pool", "Plan a trip to Zirconia", "A balcony would also work"
			items := []map[string]any{turn(before, "travel"), turn(hit, "travel"), turn(after, "travel")}
			if batch {
				code, body := e.do(&a, "v2", "POST", "/memories/batch", j(items), nil)
				e.must(200, code, body, "batch")
				var created, documents, events int
				err := e.st.Pool.QueryRow(t.Context(), `SELECT count(DISTINCT created_at),count(DISTINCT document_date),count(event_date)
					FROM memories WHERE session_id=$1`, session).Scan(&created, &documents, &events)
				if err != nil || created != 3 || documents != 1 || events != 0 {
					t.Fatalf("created=%d documents=%d events=%d err=%v", created, documents, events, err)
				}
			} else {
				for _, item := range []map[string]any{items[0], turn("Hidden before", "other"), items[1], turn("Hidden after", "other"), items[2]} {
					code, body := e.do(&a, "v2", "POST", "/memory", j(item), nil)
					e.must(200, code, body, "save")
				}
			}
			code, body := e.do(&a, "v2", "GET", "/search?query=Zirconia&project_id=travel&mode=keyword&limit=1&context_mode=session", nil, nil)
			e.must(200, code, body, "session search")
			var resp domain.SearchResponse
			if err := json.Unmarshal(body, &resp); err != nil {
				t.Fatal(err)
			}
			if len(resp.Results) != 1 || len(resp.Contexts) != 1 || len(resp.Contexts[0].Items) != 3 {
				t.Fatalf("expected one match with two visible neighbors: %s", body)
			}
			for i, want := range []string{before, hit, after} {
				got := resp.Contexts[0].Items[i]
				if got.Content != want || got.Matched != (i == 1) {
					t.Fatalf("turn %d = %+v, want %q", i, got, want)
				}
			}
		})
	}
}
