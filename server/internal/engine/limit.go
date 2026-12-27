// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"errors"
	"time"

	"github.com/memrohq/memro/server/internal/metrics"
)

// ErrBusy is returned when a search waited its whole turn for a free slot.
var ErrBusy = errors.New("search capacity is busy")

// SetSearchLimit lets at most n uncached searches (and memory graphs) use the
// database at once, each waiting up to wait for a slot (#520). With n below
// the pool size, saves, claims and status updates always find a connection:
// a burst of searches queues briefly instead of slowing every write. n <= 0
// removes the limit.
func (e *Engine) SetSearchLimit(n int, wait time.Duration) {
	if n <= 0 {
		e.slots = nil
		return
	}
	e.slots, e.slotWait = make(chan struct{}, n), wait
}

// acquire takes a search slot, or returns ErrBusy after slotWait, or the
// context's error. The returned func gives the slot back.
func (e *Engine) acquire(ctx context.Context) (func(), error) {
	if e.slots == nil {
		return func() {}, nil
	}
	select {
	case e.slots <- struct{}{}:
		return func() { <-e.slots }, nil
	default:
	}
	metrics.SearchQueued.Inc()
	timer := time.NewTimer(e.slotWait)
	defer timer.Stop()
	select {
	case e.slots <- struct{}{}:
		return func() { <-e.slots }, nil
	case <-timer.C:
		metrics.SearchBusy.Inc()
		return nil, ErrBusy
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
