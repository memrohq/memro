// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http"
	"strings"
	"sync"
	"time"
)

// authCacheTTL is how long a credential's owner is remembered. Revoking or
// signing out clears the cache at once on this instance and, through Postgres
// NOTIFY, on the others; this is the most it can lag if a notification is lost.
const authCacheTTL = 30 * time.Second

// authCache remembers who a credential (API key, session token, signing key)
// belongs to, so a request doesn't spend database round trips re-checking a
// credential seen moments ago. Only successful lookups are kept.
type authCache struct {
	mu  sync.Mutex
	m   map[string]authEntry
	gen uint64 // bumped by clear: a lookup that began before it mustn't refill the cache
	// notify tells the other instances to clear theirs (set by the server).
	notify func()
}

type authEntry struct {
	v   any
	exp time.Time
}

func (c *authCache) get(key string) (any, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.m[key]
	if !ok || time.Now().After(e.exp) {
		return nil, false
	}
	return e.v, true
}

func (c *authCache) generation() uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.gen
}

// put stores what a lookup found, unless the cache was cleared since it began.
func (c *authCache) put(key string, v any, gen uint64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if gen != c.gen {
		return
	}
	if c.m == nil || len(c.m) > 100_000 {
		c.m = map[string]authEntry{}
	}
	c.m[key] = authEntry{v, time.Now().Add(authCacheTTL)}
}

// clear forgets every credential here and on the other instances.
func (c *authCache) clear() {
	c.clearLocal()
	if c.notify != nil {
		c.notify()
	}
}

func (c *authCache) clearLocal() {
	c.mu.Lock()
	c.m = nil
	c.gen++
	c.mu.Unlock()
}

// accessRoutes are where keys, identities, sessions and accounts change.
var accessRoutes = []string{"/identity", "/api-keys", "/tenant/", "/admin/", "/auth/logout", "/auth/pair/devices/", "/orgs/", "/auth/device/approve", "/account"}

// forgetCredentials clears the auth cache after any change to who may sign in.
func (s *Server) forgetCredentials(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sw := &statusWriter{ResponseWriter: w}
		next.ServeHTTP(sw, r)
		// A refused request changed nothing: don't make every instance forget credentials.
		if r.Method == http.MethodGet || sw.status >= 400 {
			return
		}
		for _, p := range accessRoutes {
			if strings.HasPrefix(r.URL.Path, p) {
				s.auth.clear()
				return
			}
		}
	})
}
