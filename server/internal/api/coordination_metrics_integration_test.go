// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/memrohq/memro/server/internal/metrics"
	"github.com/memrohq/memro/server/internal/store"
)

// A block by a holder that stopped heartbeating is counted apart from a live
// one, so the false-block rate can be charted (#283).
func TestCoordinationCheckMetricsSplitStaleBlocks(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	email := fmt.Sprintf("check-metrics-%d@example.com", time.Now().UnixNano())
	if err := e.st.EnsureUser(ctx, email, uuid.Nil); err != nil {
		t.Fatal(err)
	}
	u, err := e.st.GetUserByEmail(ctx, email, uuid.Nil)
	if err != nil || u == nil {
		t.Fatalf("user: %v", err)
	}
	agentA, agentB := newAgent(t), newAgent(t)
	for _, a := range []*agent{&agentA, &agentB} {
		if err := e.st.CreateIdentity(ctx, a.id, &u.ID, uuid.Nil); err != nil {
			t.Fatal(err)
		}
	}
	resource := "metrics/check.go"
	code, b := e.do(&agentA, "v2", "POST", "/coordination/claim", j(map[string]any{"resource": resource, "intent": "edit"}), nil)
	e.must(200, code, b, "agent A claim")

	count := func(decision string) float64 {
		return testutil.ToFloat64(metrics.CoordinationChecks.WithLabelValues(decision))
	}
	check := func(want string) {
		t.Helper()
		before := count(want)
		code, b := e.do(&agentB, "v2", "POST", "/coordination/check", j(map[string]any{"resource": resource}), nil)
		e.must(200, code, b, "agent B check")
		if got := count(want) - before; got != 1 {
			t.Fatalf("%s checks went up by %v, want 1: %s", want, got, b)
		}
	}
	check("block")
	scope := store.CoordinationScopeKey(uuid.Nil, &u.ID, agentA.id)
	if _, err := e.st.Pool.Exec(ctx, `UPDATE coordination_leases SET heartbeat_at = NOW() - $3::interval
		WHERE scope_key = $1 AND resource = $2`, scope, resource, (store.LeaseHolderQuiet + time.Minute).String()); err != nil {
		t.Fatal(err)
	}
	check("block_stale")
	resource = "metrics/free.go"
	check("allow")
}

// A lost task attempt is counted once, and its recovery time is observed
// when a person recovers it.
func TestTaskLostAndRecoveryMetrics(t *testing.T) {
	e := setup(t)
	f := runningRecoveryTask(e)
	lost := testutil.ToFloat64(metrics.CoordinationTasksLost)
	recoveries := histogramCount(t, "memro_coordination_task_recovery_seconds")
	f.expire(e)
	status, body := f.recover(e, "resume")
	e.must(200, status, body, "resume expired attempt")
	status, body = f.recover(e, "resume")
	e.must(409, status, body, "duplicate resume")
	if got := testutil.ToFloat64(metrics.CoordinationTasksLost) - lost; got != 1 {
		t.Fatalf("lost tasks went up by %v, want 1", got)
	}
	if got := histogramCount(t, "memro_coordination_task_recovery_seconds") - recoveries; got != 1 {
		t.Fatalf("recoveries observed went up by %v, want 1", got)
	}
}

func histogramCount(t *testing.T, name string) uint64 {
	t.Helper()
	families, err := prometheus.DefaultGatherer.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range families {
		if f.GetName() == name && len(f.GetMetric()) == 1 {
			return f.GetMetric()[0].GetHistogram().GetSampleCount()
		}
	}
	return 0
}
