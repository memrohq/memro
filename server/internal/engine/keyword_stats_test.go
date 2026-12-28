// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"slices"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/testdb"
)

func TestKeywordStatsMatchScopedCounts(t *testing.T) {
	ctx := t.Context()
	pool := testdb.Pool(t)
	eng := New(pool, nil, nil)
	tenant, agent := uuid.New(), uuid.NewString()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO tenants(id,name) VALUES($1,'keyword stats')", tenant)
	defer pool.Exec(ctx, "DELETE FROM tenants WHERE id=$1", tenant)
	exec("INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", agent, tenant)
	exec(`INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,visibility,project_id,metadata)
 SELECT gen_random_uuid(),$1,$2,content,'semantic','private',project,meta::jsonb FROM (VALUES
 ('board board status','red','{}'),('global board',NULL,'{}'),('status calendar now','blue','{}'),
 ('jane@stripe.com and calendar','red','{}'),('the and a',NULL,'{}'),
 ('hidden board status','red','{"action":"claim"}')) v(content,project,meta)`, tenant, agent)
	check := func() {
		t.Helper()
		// All fixture rows are semantic. Requesting that type forces the original
		// scope counts over the identical document set. Compare IDs and BM25 scores.
		for _, project := range []string{"", "red", "blue", "missing"} {
			for _, text := range []string{"board status calendar", "stripe board", "the", "missing"} {
				q := domain.SearchQuery{AgentID: agent, Query: text, ProjectID: project}
				got, err := eng.keywordHits(ctx, q, tenant, 50)
				if err != nil {
					t.Fatal(err)
				}
				q.MemoryType = "semantic"
				want, err := eng.keywordHits(ctx, q, tenant, 50)
				if err != nil {
					t.Fatal(err)
				}
				if !slices.Equal(got, want) {
					t.Fatalf("project %q query %q cached %v exact %v", project, text, got, want)
				}
			}
		}
		var ok bool
		err := pool.QueryRow(ctx, `WITH expected AS (
 SELECT tenant_id,agent_id,k.term,memro_keyword_key(project_id) AS project,count(*) documents,sum(k.doc_length) total_length
 FROM memories CROSS JOIN LATERAL memro_keyword_terms(content) k
 WHERE agent_id=$1 AND coalesce(metadata->>'action','') NOT IN ('claim','release','intent','handoff')
 GROUP BY 1,2,3,4), actual AS (SELECT * FROM memory_keyword_stats WHERE agent_id=$1)
 SELECT NOT EXISTS ((TABLE actual EXCEPT TABLE expected) UNION ALL (TABLE expected EXCEPT TABLE actual))`, agent).Scan(&ok)
		if err != nil || !ok {
			t.Fatalf("statistics differ from live rows: %v", err)
		}
	}
	check()
	exec(`UPDATE memories SET access_count=access_count+1 WHERE agent_id=$1`, agent)
	exec(`UPDATE memories SET content='board archive calendar',project_id='blue' WHERE agent_id=$1 AND content='board board status'`, agent)
	exec(`UPDATE memories SET metadata='{}' WHERE agent_id=$1 AND metadata->>'action'='claim'`, agent)
	check()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, "DELETE FROM memories WHERE agent_id=$1", agent); err != nil {
		tx.Rollback(ctx)
		t.Fatal(err)
	}
	if err = tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	check()
	exec("DELETE FROM agent_identities WHERE id=$1", agent)
	check()
}
