// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"
)

// Timings records how long each stage of one search took, for the
// Server-Timing header (#492: recall was slow and nobody knew where). Stages
// can overlap when they run concurrently; a stage that runs twice (query
// decomposition) adds up.
type Timings struct {
	mu     sync.Mutex
	names  []string
	totals map[string]time.Duration
}

type timingsKey struct{}

// WithTimings returns a context whose search stages are recorded in t.
func WithTimings(ctx context.Context) (context.Context, *Timings) {
	t := &Timings{totals: map[string]time.Duration{}}
	return context.WithValue(ctx, timingsKey{}, t), t
}

// since adds the time since start to stage name, when ctx records timings.
func since(ctx context.Context, name string, start time.Time) {
	t, ok := ctx.Value(timingsKey{}).(*Timings)
	if !ok {
		return
	}
	d := time.Since(start)
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, seen := t.totals[name]; !seen {
		t.names = append(t.names, name)
	}
	t.totals[name] += d
}

// Header is the stages in first-recorded order, as Server-Timing entries.
func (t *Timings) Header() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	parts := make([]string, 0, len(t.names))
	for _, name := range t.names {
		parts = append(parts, fmt.Sprintf("%s;dur=%.1f", name, float64(t.totals[name].Microseconds())/1000))
	}
	return strings.Join(parts, ", ")
}
