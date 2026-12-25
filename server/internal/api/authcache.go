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
// signing out on this instance clears the cache at once; other instances
// still accept the old credential for up to this long.
const authCacheTTL = 30 * time.Second

// authCache remembers who a credential (API key, session token, signing key)
// belongs to, so a request doesn't spend database round trips re-checking a
// credential seen moments ago. Only successful lookups are kept.
type authCache struct {
	mu sync.Mutex
	m  map[string]authEntry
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

func (c *authCache) put(key string, v any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil || len(c.m) > 100_000 {
		c.m = map[string]authEntry{}
	}
	c.m[key] = authEntry{v, time.Now().Add(authCacheTTL)}
}

func (c *authCache) clear() {
	c.mu.Lock()
	c.m = nil
	c.mu.Unlock()
}

// accessRoutes are where keys, identities, sessions and accounts change.
var accessRoutes = []string{"/identity", "/api-keys", "/tenant/", "/admin/", "/auth/logout"}

// forgetCredentials clears the auth cache after any change to who may sign in.
func (s *Server) forgetCredentials(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r)
		if r.Method == http.MethodGet {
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
