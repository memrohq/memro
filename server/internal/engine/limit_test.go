// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/testdb"
)

// #520: uncached searches share a bounded number of slots; a waiter gets one
// when it frees, gives up with ErrBusy after its wait, or stops on cancel.
func TestSearchLimit(t *testing.T) {
	e := &Engine{}
	release, err := e.acquire(t.Context())
	if err != nil {
		t.Fatal("no limit set: always a slot")
	}
	release()

	e.SetSearchLimit(2, 50*time.Millisecond)
	r1, _ := e.acquire(t.Context())
	r2, _ := e.acquire(t.Context())
	start := time.Now()
	if _, err := e.acquire(t.Context()); !errors.Is(err, ErrBusy) || time.Since(start) < 40*time.Millisecond {
		t.Fatalf("third search: %v after %v, want ErrBusy after the wait", err, time.Since(start))
	}
	go func() { time.Sleep(10 * time.Millisecond); r1() }()
	r3, err := e.acquire(t.Context())
	if err != nil {
		t.Fatalf("a freed slot goes to the waiter: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := e.acquire(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled waiter: %v", err)
	}
	r2()
	r3()
	if len(e.slots) != 0 {
		t.Fatalf("%d slots still held", len(e.slots))
	}
}

// If one organization occupies its allowance, another organization must
// still be able to run. Personal accounts share the default tenant.
func TestOwnerSearchIsolation(t *testing.T) {
	e := &Engine{}
	e.SetSearchLimit(3, 50*time.Millisecond)
	e.SetOwnerSearchLimit(1)
	take := func(tenant uuid.UUID, agent string) (func(), error) {
		return e.acquireSearch(t.Context(), tenant, agent)
	}
	org := uuid.New()
	release, err := take(org, "one")
	if err != nil {
		t.Fatal(err)
	}
	if extra, err := take(org, "two"); !errors.Is(err, ErrBusy) {
		if extra != nil {
			extra()
		}
		t.Fatalf("second identity in saturated organization: %v, want ErrBusy", err)
	}
	a, err := take(domain.DefaultTenantID, "person-a")
	if err != nil {
		t.Fatal(err)
	}
	b, err := take(domain.DefaultTenantID, "person-b")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := take(uuid.New(), "another"); !errors.Is(err, ErrBusy) {
		t.Fatalf("global cap: %v", err)
	}
	a()
	b()
	release()
	if len(e.owners.active) != 0 {
		t.Fatal("released or timed-out owner retained")
	}
}

func TestOwnerSearchCacheAndGraph(t *testing.T) {
	ctx := t.Context()
	db := testdb.Pool(t)
	tenant, agent := uuid.New(), uuid.NewString()
	if _, err := db.Exec(ctx, "INSERT INTO tenants(id,name) VALUES($1,'limit')", tenant); err != nil {
		t.Fatal(err)
	}
	defer db.Exec(ctx, "DELETE FROM tenants WHERE id=$1", tenant)
	if _, err := db.Exec(ctx, "INSERT INTO agent_identities(id,tenant_id) VALUES($1,$2)", agent, tenant); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(ctx, `INSERT INTO memories(id,tenant_id,agent_id,content,memory_type,visibility,created_at) VALUES(gen_random_uuid(),$1,$2,'Quartz clock','semantic','private',now())`, tenant, agent); err != nil {
		t.Fatal(err)
	}
	e := New(db, nil, nil)
	e.SetOwnerSearchLimit(1)
	q := domain.SearchQuery{AgentID: agent, Mode: "keyword", Query: "Quartz", Limit: 10}
	warm := func() {
		t.Helper()
		if r, err := e.Search(ctx, q, tenant); err != nil || len(r.Results) != 1 {
			t.Fatalf("warm search: %v %v", r, err)
		}
		if _, err := e.MemoryGraph(ctx, agent, tenant, 10); err != nil {
			t.Fatal(err)
		}
	}
	warm()
	// A cache hit still needs a database revision check. Even that lookup
	// must wait when doing it would consume the reserved write capacity.
	e.SetSearchLimit(1, 10*time.Millisecond)
	unblock, err := e.acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.Search(ctx, q, tenant); !errors.Is(err, ErrBusy) {
		t.Errorf("saturated cached search: %v, want ErrBusy", err)
	}
	if _, err := e.MemoryGraph(ctx, agent, tenant, 10); !errors.Is(err, ErrBusy) {
		t.Errorf("saturated cached graph: %v, want ErrBusy", err)
	}
	unblock()
	warm()
	// With both limits enabled, even a hit must respect the owner's
	// allowance before using the global slot available to a peer.
	e.SetSearchLimit(2, time.Second)
	hold, err := e.acquireSearch(ctx, tenant, "second")
	if err != nil {
		t.Fatal(err)
	}
	reads := db.Stat().AcquireCount()
	if _, err := e.Search(ctx, q, tenant); !errors.Is(err, ErrBusy) {
		t.Errorf("over-limit cached search: %v, want ErrBusy", err)
	}
	if _, err := e.MemoryGraph(ctx, agent, tenant, 10); !errors.Is(err, ErrBusy) {
		t.Errorf("over-limit cached graph: %v, want ErrBusy", err)
	}
	if db.Stat().AcquireCount() != reads {
		t.Error("over-limit owner reached the database")
	}
	peer, err := e.acquireSearch(ctx, uuid.New(), "peer")
	if err != nil {
		t.Fatal(err)
	}
	peer()
	hold()
	e.SetSearchLimit(0, 0)
	release, err := e.acquireSearch(ctx, tenant, "other")
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	warm()
	q.Query = "clock"
	if _, err := e.Search(ctx, q, tenant); !errors.Is(err, ErrBusy) {
		t.Fatalf("cold search: %v", err)
	}
	if _, err := e.MemoryGraph(ctx, agent, tenant, 11); !errors.Is(err, ErrBusy) {
		t.Fatalf("cold graph: %v", err)
	}
}

func TestOneOwnerBurstLeavesCapacityForPeer(t *testing.T) {
	e := &Engine{}
	e.SetSearchLimit(15, time.Second)
	e.SetOwnerSearchLimit(3)
	org := uuid.New()
	type result struct {
		release func()
		err     error
	}
	results := make(chan result, 70)
	for range cap(results) {
		go func() {
			release, err := e.acquireSearch(t.Context(), org, uuid.NewString())
			results <- result{release, err}
		}()
	}
	// Hold every successful admission until the whole burst has been decided.
	admitted := 0
	for range cap(results) {
		r := <-results
		if r.err == nil {
			defer r.release()
			admitted++
		} else if !errors.Is(r.err, ErrBusy) {
			t.Fatal(r.err)
		}
	}
	if admitted != 3 {
		t.Fatalf("admitted %d searches, want 3", admitted)
	}
	release, err := e.acquireSearch(t.Context(), uuid.New(), "peer")
	if err != nil {
		t.Fatalf("peer request: %v", err)
	}
	release()
}
