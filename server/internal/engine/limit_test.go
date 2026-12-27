// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"errors"
	"testing"
	"time"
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
