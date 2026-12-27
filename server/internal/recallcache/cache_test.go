// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package recallcache

import (
	"testing"
	"time"
)

func TestSpaceAndInvalidation(t *testing.T) {
	now := time.Now()
	c := New[int](3, 12, time.Minute)
	c.Set("a", "one", 1, 3, now)
	c.Set("b", "two", 2, 3, now)
	c.Set("a", "one", 3, 3, now)
	c.Set("c", "one", 4, 5, now)
	if c.Len() != 2 || c.used != 10 || len(c.groups) != 1 {
		t.Fatalf("eviction: %+v", c)
	}
	if v, ok := c.Get("a", now); !ok || v != 3 {
		t.Fatal("replacement lost")
	}
	c.Set("d", "other", 5, 12, now)
	if c.Len() != 2 {
		t.Fatal("oversized value evicted useful entries")
	}
	c.Invalidate("one")
	if c.Len() != 0 || c.used != 0 || len(c.groups) != 0 || c.fifo.Len() != 0 {
		t.Fatal("retained invalidated entries")
	}
}

func TestCountAndExpiry(t *testing.T) {
	now := time.Now()
	c := New[int](1, 100, time.Minute)
	c.Set("a", "", 1, 1, now)
	c.Set("b", "", 2, 1, now)
	if _, ok := c.Get("a", now); ok {
		t.Fatal("entry limit exceeded")
	}
	if _, ok := c.Get("b", now.Add(time.Minute)); ok || c.Len() != 0 || c.used != 0 {
		t.Fatal("expired entry retained")
	}
	disabled := New[int](0, 100, time.Minute)
	disabled.Set("a", "", 1, 1, now)
	if disabled.Len() != 0 {
		t.Fatal("disabled cache stored an entry")
	}
}

func TestWritesReclaimExpiredGroups(t *testing.T) {
	now := time.Now()
	c := New[int](100, 1000, time.Minute)
	c.Set("expired", "one", 1, 1, now)
	c.Set("recent", "two", 2, 1, now.Add(30*time.Second))
	c.Set("new", "three", 3, 1, now.Add(time.Minute))
	if c.Len() != 2 || len(c.groups) != 2 || c.groups["one"] != nil {
		t.Fatal("expired group retained")
	}
}
