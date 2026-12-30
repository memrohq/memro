// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/metrics"
)

// ErrBusy is returned when an owner is saturated or the global wait expires.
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

// Personal identities share the default tenant. Organizations share an
// allowance across identities so creating another key cannot bypass it.
type searchOwner struct {
	tenant   uuid.UUID
	personal string
}
type ownerSlots struct {
	mu     sync.Mutex
	limit  int
	active map[searchOwner]int
}

// SetOwnerSearchLimit is configured at startup, before requests are served.
// Count requests waiting in the global queue too, to keep one owner's burst
// from filling it. Excess requests use the existing 503/Retry-After path.
func (e *Engine) SetOwnerSearchLimit(n int) {
	e.owners = nil
	if n > 0 {
		e.owners = &ownerSlots{limit: n, active: make(map[searchOwner]int)}
	}
}

func (s *ownerSlots) release(key searchOwner) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active[key] <= 1 {
		delete(s.active, key)
	} else {
		s.active[key]--
	}
}

func (e *Engine) acquireSearch(ctx context.Context, tenant uuid.UUID, agent string) (func(), error) {
	s := e.owners
	if s == nil {
		return e.acquire(ctx)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	key := searchOwner{tenant: tenant}
	if tenant == domain.DefaultTenantID {
		key.personal = agent
	}
	s.mu.Lock()
	if s.active[key] >= s.limit {
		s.mu.Unlock()
		metrics.SearchBusy.Inc()
		return nil, ErrBusy
	}
	s.active[key]++
	s.mu.Unlock()
	release, err := e.acquire(ctx)
	if err != nil {
		s.release(key)
		return nil, err
	}
	return func() { release(); s.release(key) }, nil
}
