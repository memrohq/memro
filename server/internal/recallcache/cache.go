// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package recallcache stores fixed-TTL entries in expiry order.
// Callers hold their own lock across cache and in-flight operations.
package recallcache

import (
	"container/list"
	"time"
)

type entry[T any] struct {
	key, group string
	value      T
	expires    time.Time
	bytes      int
}

type Cache[T any] struct {
	maxEntries, maxBytes, used int
	ttl                        time.Duration
	entries                    map[string]*list.Element
	groups                     map[string]map[string]struct{}
	fifo                       list.List
}

func New[T any](count, bytes int, ttl time.Duration) *Cache[T] {
	return &Cache[T]{maxEntries: count, maxBytes: bytes, ttl: ttl, entries: make(map[string]*list.Element), groups: make(map[string]map[string]struct{})}
}

func (c *Cache[T]) Len() int { return len(c.entries) }

func (c *Cache[T]) Get(key string, now time.Time) (T, bool) {
	if el := c.entries[key]; el != nil {
		e := el.Value.(*entry[T])
		if now.Before(e.expires) {
			return e.value, true
		}
		c.remove(el)
	}
	var zero T
	return zero, false
}

// Set charges the key and caller-supplied payload size. A blank group opts
// out of the secondary index used for per-agent invalidation.
func (c *Cache[T]) Set(key, group string, value T, bytes int, now time.Time) {
	// Fixed TTL means the oldest insert expires first. Each entry leaves once.
	for el := c.fifo.Front(); el != nil && !now.Before(el.Value.(*entry[T]).expires); el = c.fifo.Front() {
		c.remove(el)
	}
	if el := c.entries[key]; el != nil {
		c.remove(el)
	}
	bytes += len(key)
	if c.maxEntries <= 0 || bytes > c.maxBytes {
		return
	}
	for c.Len() >= c.maxEntries || c.used+bytes > c.maxBytes {
		c.remove(c.fifo.Front())
	}
	c.entries[key] = c.fifo.PushBack(&entry[T]{key, group, value, now.Add(c.ttl), bytes})
	c.used += bytes
	if group != "" {
		if c.groups[group] == nil {
			c.groups[group] = make(map[string]struct{})
		}
		c.groups[group][key] = struct{}{}
	}
}

func (c *Cache[T]) remove(el *list.Element) {
	e := c.fifo.Remove(el).(*entry[T])
	delete(c.entries, e.key)
	c.used -= e.bytes
	if keys := c.groups[e.group]; keys != nil {
		delete(keys, e.key)
		if len(keys) == 0 {
			delete(c.groups, e.group)
		}
	}
}

func (c *Cache[T]) Invalidate(group string) {
	for key := range c.groups[group] {
		c.remove(c.entries[key])
	}
}
