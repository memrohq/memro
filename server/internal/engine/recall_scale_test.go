// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

//go:build vector_scale

package engine

import (
	"os"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/testdb"
)

// Same owner, content distribution and project as #518. All rows are semantic,
// so an explicit type forces the live-count reference over exactly the same rows.
func TestRecallCountsAtScale(t *testing.T) {
	if os.Getenv("SCALE_ROWS") != "1000000" {
		t.Skip("opt in with SCALE_ROWS=1000000 on a disposable database")
	}
	ctx := t.Context()
	db := testdb.Pool(t)
	e := New(db, nil, nil)
	tenant, agent := uuid.New(), uuid.NewString()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO tenants(id,name) VALUES($1,'scale')", tenant)
	exec("INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", agent, tenant)
	for start := 1; start <= 1000000; start += 10000 {
		exec(`INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,visibility,project_id)
 SELECT gen_random_uuid(),$1,$2,'board status shard'||(i%100)||' note '||i,'semantic','private','board'
 FROM generate_series($3::int,$4::int) i`, tenant, agent, start, start+9999)
		size := start + 9999
		if size != 10000 && size != 1000000 {
			continue
		}
		exec("ANALYZE memories; ANALYZE memory_keyword_stats")
		for _, word := range []string{"7777", "shard25"} {
			samples := [2][]time.Duration{}
			for i := -1; i < 10; i++ {
				var pair [2][]keywordHit
				for j := range 2 {
					k := (i + 1 + j) % 2
					q := domain.SearchQuery{AgentID: agent, ProjectID: "board", Query: word, MemoryType: []string{"semantic", ""}[k]}
					then := time.Now()
					hits, err := e.keywordHits(ctx, q, tenant, 50)
					elapsed := time.Since(then)
					if err != nil || len(hits) == 0 {
						t.Fatalf("keyword hits %d: %v", len(hits), err)
					}
					pair[k] = hits
					if i >= 0 {
						samples[k] = append(samples[k], elapsed)
					}
				}
				// Broad queries may fill the unordered 5,000-row shortlist differently.
				if word == "7777" && !slices.Equal(pair[0], pair[1]) {
					t.Fatal("unique probe scores or IDs changed")
				}
			}
			for k, d := range samples {
				slices.Sort(d)
				t.Logf("rows=%d query=%s counts=%s p50=%v p95=%v", size, word, []string{"live", "maintained"}[k], d[4], d[9])
			}
		}
	}
}
