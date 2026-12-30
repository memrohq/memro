// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"net/url"
	"testing"

	"github.com/memrohq/memro/server/internal/domain"
)

func TestPastAnswers(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	old := e.remember(a, "Quartz storage previously ran on Redis", "semantic")
	current := e.remember(a, "Quartz storage uses SQLite", "semantic")
	ctx := context.Background()
	// Search interprets calendar dates in UTC, independent of the database time zone.
	_, err := e.st.Pool.Exec(ctx, `UPDATE memories SET valid_from=CASE WHEN id=$1 THEN '2024-01-01T00:00:00Z'::timestamptz ELSE '2025-02-01T00:00:00Z'::timestamptz END WHERE id IN ($1,$2)`, old, current)
	if err != nil {
		t.Fatal(err)
	}
	_, err = e.st.Pool.Exec(ctx, `INSERT INTO memory_relations (id,tenant_id,source_memory_id,target_memory_id,relation_type,created_by)
 SELECT gen_random_uuid(),tenant_id,id,$1,'updates',agent_id FROM memories WHERE id=$2`, old, current)
	if err != nil {
		t.Fatal(err)
	}
	check := func(query, expected string) {
		t.Helper()
		code, b := e.do(&a, "v2", "GET", "/search?query="+url.QueryEscape(query)+"&mode=keyword&limit=1", nil, nil)
		e.must(200, code, b, "search")
		var got domain.SearchResponse
		if err := json.Unmarshal(b, &got); err != nil || len(got.Results) != 1 || got.Results[0].MemoryID != expected {
			t.Fatalf("%s: %s", query, b)
		}
	}
	check("What was true on 2025-01-31 about Quartz storage?", old)
	check("What did we use before for Quartz storage?", old)
	check("Quartz storage as of 2025-02-02", current)
	_, err = e.st.Pool.Exec(ctx, `UPDATE memories SET valid_until='2025-02-01T00:00:00Z' WHERE id=$1`, old)
	if err != nil {
		t.Fatal(err)
	}
	check("What did we use before for Quartz?", old)
}
