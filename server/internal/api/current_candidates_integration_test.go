// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"github.com/memrohq/memro/server/internal/domain"
	"testing"
)

func TestCurrentSearchSkipsOnlyVisibleUpdates(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	old := e.remember(a, "Quartz Quartz Quartz", "semantic")
	newer := e.remember(a, "Quartz replacement in active production", "semantic")
	ctx := context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := e.st.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO memory_relations (id,tenant_id,source_memory_id,target_memory_id,relation_type,created_by) SELECT gen_random_uuid(),tenant_id,id,$1,'updates',agent_id FROM memories WHERE id=$2`, old, newer)
	check := func(extra, expected string) {
		t.Helper()
		code, b := e.do(&a, "v2", "GET", "/search?query=current+Quartz&mode=keyword&limit=1"+extra, nil, nil)
		e.must(200, code, b, "search")
		var got domain.SearchResponse
		if err := json.Unmarshal(b, &got); err != nil || len(got.Results) != 1 || got.Results[0].MemoryID != expected {
			t.Fatalf("%s: %s", extra, b)
		}
	}
	check("", newer)
	check("&valid_at=all", old)
	check("&resolve_conflicts=false", old)
	exec("UPDATE memories SET project_id='other' WHERE id=$1", newer)
	check("&project_id=mine", old)
	exec("UPDATE memories SET valid_until=now()-interval '1 hour',valid_from=now()-interval '2 hours' WHERE id=$1", newer)
	check("", old)
	exec("UPDATE memories SET valid_until=NULL,valid_from=now()+interval '1 day' WHERE id=$1", newer)
	check("", old)
}
