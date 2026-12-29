// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package scale exercises the public engine and store on a disposable database.
package scale_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"runtime/pprof"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/store"
	"github.com/memrohq/memro/server/internal/testdb"
	"github.com/pgvector/pgvector-go"
)

func TestMain(m *testing.M) {
	if os.Getenv("SCALE_ROWS") == "" {
		os.Exit(m.Run())
	}
	os.Exit(testdb.Run(m, "scale"))
}

type counter struct{ atomic.Int64 }

func (c *counter) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	c.Add(1)
	return ctx
}
func (*counter) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}
func (*counter) TraceBatchStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceBatchStartData) context.Context {
	return ctx
}
func (c *counter) TraceBatchQuery(context.Context, *pgx.Conn, pgx.TraceBatchQueryData) { c.Add(1) }
func (*counter) TraceBatchEnd(context.Context, *pgx.Conn, pgx.TraceBatchEndData)       {}

func percentile(d []time.Duration, p int) float64 { return float64(d[(len(d)*p+99)/100-1]) / 1e6 }
func TestPercentiles(t *testing.T) {
	if percentile([]time.Duration{time.Millisecond, 2 * time.Millisecond}, 50) != 1 || percentile([]time.Duration{time.Millisecond}, 99) != 1 {
		t.Fatal("nearest rank")
	}
}

func TestScale(t *testing.T) {
	if os.Getenv("SCALE_ROWS") == "" {
		return // opt in via bench/scale/run.sh
	}
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	setting := func(key string, max int) int {
		v, err := strconv.Atoi(os.Getenv(key))
		if err != nil || v < 1 || v > max {
			t.Fatalf("invalid %s", key)
		}
		return v
	}
	size, dims, n, agents := setting("SCALE_ROWS", 1000000), setting("SCALE_DIMS", 1536), setting("SCALE_SAMPLES", 10000), setting("SCALE_AGENTS", 1000)
	if size < 1000 || dims < 2 || agents < 3 {
		t.Fatal("requires >=1000 rows, 2 dimensions and 3 agents")
	}
	probe := os.Getenv("SCALE_NEIGHBORS") != ""
	rare := os.Getenv("SCALE_RARE_ROWS") != ""
	if rare && (!probe || os.Getenv("SCALE_WAVES") == "") {
		t.Fatal("SCALE_RARE_ROWS requires SCALE_NEIGHBORS and SCALE_WAVES")
	}
	if !probe && os.Getenv("SCALE_OUT") == "" {
		t.Fatal("use bench/scale/run.sh to select a profile directory")
	}
	cfg := testdb.Pool(t).Config()
	reserve := os.Getenv("SCALE_WRITE_RESERVE")
	if reserve != "" {
		// Match the server pool default for the paired 0/5 comparison only.
		cfg.MaxConns = 20
	}
	calls := new(counter)
	cfg.ConnConfig.Tracer = calls
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	must(err)
	defer pool.Close()
	exec := func(sql string, args ...any) { t.Helper(); _, err := pool.Exec(ctx, sql, args...); must(err) }
	st := store.New(pool)
	type owner struct {
		id     string
		tenant uuid.UUID
	}
	makeOwner := func(id string) owner {
		a := owner{id, uuid.New()}
		exec("INSERT INTO tenants(id,name) VALUES($1,$2)", a.tenant, id)
		exec("INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", id, a.tenant)
		return a
	}
	big, small := makeOwner("large"), makeOwner("small")
	seed := func(a owner, count int, offset float64) {
		// Keep a fixed gap between the nearest 50 points to avoid float32
		// distance ties at a million rows. The other coordinates are padding.
		for start := 1; start <= count; start += 10000 {
			exec(`WITH added AS (
 INSERT INTO memories(id,agent_id,tenant_id,content,memory_type,visibility,confidence,created_at,document_date,project_id)
 SELECT gen_random_uuid(),$1,$2,'board status shard'||(i%100)||' note '||i,'semantic','private',1,now(),now(),'board'
 FROM generate_series($3::int,$4::int) i RETURNING id,content),
 points AS (SELECT id, split_part(content,' ',5)::real AS i FROM added)
 INSERT INTO memory_embeddings(memory_id,tenant_id,agent_id,model,dims,embedding)
 SELECT id,$2,$1,'fixture',$5,(ARRAY[1::real,
 ($6::real+CASE WHEN i <= 50 THEN 0.4::real + i/100 ELSE 1::real + i/$7::real END)]
 || array_fill(0::real,ARRAY[$5::int-2]))::vector FROM points`, a.id, a.tenant, start, min(start+9999, count), dims, offset, count)
		}
	}
	if !probe {
		seed(big, size, 0)
	}
	seed(small, 100, 2)
	exec("ANALYZE memories; ANALYZE memory_embeddings")
	vec := make([]float32, dims)
	vec[0] = 1
	vec[1] = 0.375
	payload, err := json.Marshal(map[string]any{"data": []any{map[string]any{"embedding": vec}}})
	must(err)
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write(payload) }))
	defer host.Close()
	provider := embed.New("openai", "fixture", "fixture", "", host.URL, agents+n+8)
	eng := engine.New(pool, provider, nil)
	if reserve != "" {
		limiter, ok := any(eng).(interface{ SetSearchLimit(int, time.Duration) })
		if !ok {
			t.Fatal("reserve comparison requires the search limiter from #521")
		}
		switch reserve {
		case "0":
			limiter.SetSearchLimit(0, 3*time.Second)
		case "5":
			limiter.SetSearchLimit(int(cfg.MaxConns)-5, 3*time.Second)
		default:
			t.Fatal("SCALE_WRITE_RESERVE must be 0 or 5")
		}
	}
	const k = 10
	search := func(a owner, query, mode string) ([]domain.SearchResult, error) {
		r, err := eng.Search(ctx, domain.SearchQuery{AgentID: a.id, ProjectID: "board", Mode: mode, Query: query, Limit: k, ResolveContradictions: true}, a.tenant)
		if err != nil {
			return nil, err
		}
		if len(r.Results) != k {
			return nil, fmt.Errorf("%s got %d results", a.id, len(r.Results))
		}
		return r.Results, nil
	}
	save := func(a owner, i int, kind domain.MemoryType) error {
		now := time.Now()
		return st.InsertMemory(ctx, &domain.Memory{ID: uuid.New(), AgentID: a.id, TenantID: a.tenant, Content: fmt.Sprintf("fixture record %d", i), MemoryType: kind, Visibility: "private", CreatedAt: now, DocumentDate: now, LastAccessedAt: now, Confidence: 1})
	}
	if probe {
		neighbors := setting("SCALE_NEIGHBORS", min(size, 10000))
		waves := 0
		if os.Getenv("SCALE_WAVES") != "" {
			waves = setting("SCALE_WAVES", 100)
			if agents > neighbors || size/neighbors < k {
				t.Fatal("bursts require one neighbor per worker and at least ten rows per neighbor")
			}
		}
		owners := make([]owner, neighbors)
		// The other owners have closer vectors and identical keywords. Check
		// IDs against the original account even when content looks identical.
		rows, err := pool.Query(ctx, "SELECT id::text FROM memories WHERE tenant_id=$1 AND agent_id=$2", small.tenant, small.id)
		must(err)
		allowed, err := pgx.CollectRows(rows, pgx.RowTo[string])
		must(err)
		run := func(label string) {
			times := make([]time.Duration, n)
			for i := -5; i < n; i++ {
				if i == 0 {
					calls.Store(0)
				}
				eng.Cache().InvalidateAgent(small.id)
				start := time.Now()
				results, err := search(small, "shard25", "hybrid")
				elapsed := time.Since(start)
				must(err)
				for _, result := range results {
					if !slices.Contains(allowed, result.MemoryID) {
						t.Fatalf("%s: unexpected memory %s", label, result.MemoryID)
					}
				}
				if i >= 0 {
					times[i] = elapsed
				}
			}
			slices.Sort(times)
			fmt.Printf("PROBE %s neighbors=%d rows=%d dims=%d samples=%d p50=%.3f p95=%.3f p99=%.3f ms SQL/op=%.2f\n", label, neighbors, size, dims, n, percentile(times, 50), percentile(times, 95), percentile(times, 99), float64(calls.Load())/float64(n))
		}
		exec("ANALYZE memory_keyword_stats")
		run("before")
		for i := 0; i < neighbors; i++ {
			a := big
			if i > 0 {
				a = makeOwner(fmt.Sprintf("neighbor%d", i))
			}
			count := size / neighbors
			if i < size%neighbors {
				count++
			}
			owners[i] = a
			seed(a, count, 0)
		}
		exec("ANALYZE memories; ANALYZE memory_embeddings; ANALYZE memory_keyword_stats")
		run("after")
		if waves > 0 {
			foreground := small
			var target uuid.UUID
			var first int
			var startLSN string
			if rare {
				count := setting("SCALE_RARE_ROWS", 1000000)
				if count <= 5000 {
					t.Fatal("rare probe needs more than 5000 common matches")
				}
				foreground = makeOwner("crowded")
				// Insert the only rare match last, beyond the ordinary shortlist.
				exec(`INSERT INTO memories(id,agent_id,tenant_id,content,memory_type,visibility,project_id)
 SELECT gen_random_uuid(),$1,$2,'deployment report '||i,'semantic','private','board'
 FROM generate_series(1,$3::int) i`, foreground.id, foreground.tenant, count)
				target = uuid.New()
				exec(`INSERT INTO memories(id,agent_id,tenant_id,content,memory_type,visibility,project_id)
 VALUES ($1,$2,$3,'Zirconium controls billing retries','semantic','private','board')`, target, foreground.id, foreground.tenant)
				exec("ANALYZE memories; ANALYZE memory_keyword_stats")
				// WAL is cluster-wide. Measure only the burst on an isolated
				// server, outside the timed calls and pool acquisition counts.
				must(pool.QueryRow(ctx, "SELECT pg_current_wal_insert_lsn()::text").Scan(&startLSN))
			}
			before := pool.Stat()
			fmt.Printf("BURST pool=%d reserve=%s\n", cfg.MaxConns, reserve)
			tenantBursts(t, waves, agents, func(round, i int) error {
				if i == agents {
					eng.Cache().InvalidateAgent(foreground.id)
					if rare {
						results, err := search(foreground, "deployment zirconium", "keyword")
						if err != nil {
							return err
						}
						if results[0].MemoryID == target.String() {
							first++
						}
						return nil
					}
					results, err := search(small, "shard25", "hybrid")
					if err != nil {
						return err
					}
					for _, r := range results {
						if !slices.Contains(allowed, r.MemoryID) {
							return fmt.Errorf("unexpected foreground memory %s", r.MemoryID)
						}
					}
					return nil
				}
				a := owners[i]
				switch i % 3 {
				case 0:
					eng.Cache().InvalidateAgent(a.id)
					_, err := search(a, "shard25", "hybrid")
					return err
				case 1:
					return save(a, round, domain.Semantic)
				default:
					res, err := st.ClaimLease(ctx, "tenant:"+a.tenant.String(), fmt.Sprintf("board/wave%d.go", round), a.id, "codex:"+a.id, "benchmark", time.Minute)
					if err == nil && !res.Granted {
						return fmt.Errorf("claim denied")
					}
					return err
				}
			})
			after := pool.Stat()
			if rare {
				var walBytes int64
				must(pool.QueryRow(ctx, "SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(),$1::text::pg_lsn)::bigint", startLSN).Scan(&walBytes))
				fmt.Printf("BURST cluster_wal_bytes=%d\n", walBytes)
				fmt.Printf("BURST rare rank-one=%d/%d\n", first, waves)
				if first != waves {
					t.Errorf("lost rare fact in %d waves", waves-first)
				}
			}
			fmt.Printf("BURST acquisitions=%d waited=%d total_empty_wait=%s\n", after.AcquireCount()-before.AcquireCount(), after.EmptyAcquireCount()-before.EmptyAcquireCount(), after.EmptyAcquireWaitTime()-before.EmptyAcquireWaitTime())
		}
		return
	}
	// Force an exact reference even when expression indexes exist.
	for _, a := range []owner{big, small} {
		rows, err := pool.Query(ctx, `SELECT memory_id::text FROM memory_embeddings WHERE agent_id=$1 AND tenant_id=$2 ORDER BY (embedding <=> $3)+0 LIMIT $4`, a.id, a.tenant, pgvector.NewVector(vec), k)
		must(err)
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		must(err)
		got, err := search(a, "quality", "semantic")
		must(err)
		hits := 0
		for _, r := range got {
			if slices.Contains(ids, r.MemoryID) {
				hits++
			}
		}
		fmt.Printf("SCALE recall@%d %s %d/%d\n", k, a.id, hits, k)
	}
	// Known updates point from two new notes to the two closest older notes.
	// Measure raw exposure separately from stale facts passed off as current.
	stale := makeOwner("history")
	seed(stale, 100, 0)
	exec(`INSERT INTO memory_relations(id,tenant_id,source_memory_id,target_memory_id,relation_type,confidence,created_by)
 SELECT gen_random_uuid(),$1,n.id,o.id,'updates',1,$2 FROM memories n JOIN memories o ON o.agent_id=n.agent_id
 WHERE n.agent_id=$2 AND (n.content,o.content) IN (('board status shard3 note 3','board status shard1 note 1'),('board status shard4 note 4','board status shard2 note 2'))`, stale.tenant, stale.id)
	history, err := search(stale, "current board", "semantic")
	must(err)
	old, unmarked := 0, 0
	for _, r := range history {
		if r.Content == "board status shard1 note 1" || r.Content == "board status shard2 note 2" {
			old++
			if !r.IsSuperseded {
				unmarked++
			}
		}
	}
	fmt.Printf("SCALE stale in top %d: %d/%d, unmarked: %d/%d\n", k, old, k, unmarked, k)
	cpu, err := os.Create(os.Getenv("SCALE_OUT") + "/cpu.pprof")
	must(err)
	defer cpu.Close()
	must(pprof.StartCPUProfile(cpu))
	defer pprof.StopCPUProfile()
	fmt.Println("SCALE | stage | ops | p50 ms | p95 ms | p99 ms | allocs/op | SQL/op |")
	fmt.Println("SCALE |---|---:|---:|---:|---:|---:|---:|")
	measure := func(label string, count int, concurrent bool, fn func(int) error) {
		d := make([]time.Duration, count)
		errs := make([]error, count)
		var before, after runtime.MemStats
		start := make(chan struct{})
		var wg sync.WaitGroup
		run := func(i int) { now := time.Now(); errs[i] = fn(i); d[i] = time.Since(now) }
		if concurrent {
			for i := range count {
				wg.Add(1)
				go func() { defer wg.Done(); <-start; run(i) }()
			}
		}
		calls.Store(0)
		runtime.ReadMemStats(&before)
		if concurrent {
			close(start)
			wg.Wait()
		} else {
			for i := range count {
				run(i)
			}
		}
		runtime.ReadMemStats(&after)
		for _, e := range errs {
			must(e)
		}
		if concurrent {
			for i, name := range []string{"recall", "save", "claim"} {
				var part []time.Duration
				for j := i; j < count; j += 3 {
					part = append(part, d[j])
				}
				slices.Sort(part)
				fmt.Printf("SCALE | mixed %s | %d | %.3f | %.3f | %.3f | — | — |\n", name, len(part), percentile(part, 50), percentile(part, 95), percentile(part, 99))
			}
		}
		slices.Sort(d)
		fmt.Printf("SCALE | %s | %d | %.3f | %.3f | %.3f | %.1f | %.2f |\n", label, count, percentile(d, 50), percentile(d, 95), percentile(d, 99), float64(after.Mallocs-before.Mallocs)/float64(count), float64(calls.Load())/float64(count))
	}
	for _, stage := range []string{"cold", "warm", "cached", "small"} {
		a := big
		if stage == "small" {
			a = small
		}
		const query = "shard25"
		_, err := search(a, query, "hybrid")
		must(err)
		measure(stage, n, false, func(i int) error {
			q := query
			if stage == "cold" {
				q += fmt.Sprintf(" cold%d", i)
			}
			if stage == "warm" || stage == "small" {
				eng.Cache().InvalidateAgent(a.id)
			}
			_, err := search(a, q, "hybrid")
			return err
		})
	}
	measure("save", n, false, func(i int) error { return save(big, i, domain.Semantic) })
	workers := make([]owner, agents)
	for i := range workers {
		workers[i] = makeOwner(fmt.Sprintf("agent%d", i))
		if i%3 == 0 {
			seed(workers[i], 60, 1)
		}
	}
	exec("ANALYZE memories; ANALYZE memory_embeddings")
	measure("mixed", agents, true, func(i int) error {
		a := workers[i]
		switch i % 3 {
		case 0:
			_, err := search(a, "shard25", "hybrid")
			return err
		case 1:
			return save(a, i, domain.Semantic)
		default:
			res, err := st.ClaimLease(ctx, "tenant:"+a.tenant.String(), "board/a.go", a.id, "codex:"+a.id, "benchmark", time.Minute)
			if err == nil && !res.Granted {
				return fmt.Errorf("claim denied")
			}
			return err
		}
	})
	if reserve != "" {
		// Limit this comparison to the mixed burst, without unrelated evolution.
		return
	}
	// On branches with incremental upkeep, benchmark a settled catalog.
	// Seed/import backlog is unrelated to the three new episodes per turn.
	worker, hasWorker := any(eng).(interface{ RunUpkeep(context.Context) })
	if hasWorker {
		exec("TRUNCATE memory_upkeep")
	}
	measure("evolve", min(5, n), false, func(i int) error {
		for j := range 3 {
			if err := save(big, 3*i+j, domain.Episodic); err != nil {
				return err
			}
		}
		_, err := eng.Evolve(ctx, big.id, big.tenant)
		return err
	})
	if hasWorker {
		// Time actual background pickup including the tick, using a separate
		// observer pool so polling doesn't inflate the worker SQL count.
		exec("TRUNCATE memory_upkeep")
		bg, cancel := context.WithTimeout(ctx, time.Minute)
		done := make(chan struct{})
		go func() { defer close(done); worker.RunUpkeep(bg) }()
		defer func() { cancel(); <-done }()
		measure("background", min(5, n), false, func(i int) error {
			for j := range 3 {
				if err := save(big, 100000+3*i+j, domain.Episodic); err != nil {
					return err
				}
			}
			for {
				var pending bool
				if err := testdb.Pool(t).QueryRow(bg, "SELECT EXISTS(SELECT FROM memory_upkeep WHERE agent_id=$1)", big.id).Scan(&pending); err != nil {
					return err
				}
				if !pending {
					return nil
				}
				time.Sleep(25 * time.Millisecond)
			}
		})
		cancel()
		<-done
	}
	heap, err := os.Create(os.Getenv("SCALE_OUT") + "/heap.pprof")
	must(err)
	defer heap.Close()
	runtime.GC()
	must(pprof.WriteHeapProfile(heap))
	runtime.KeepAlive(eng) // Include live engine caches in the post-GC snapshot.
}
