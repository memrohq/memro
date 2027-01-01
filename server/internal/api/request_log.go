// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

// requestLog counts authenticated requests per agent, day, route, status and
// client in memory, and RunRequestLog adds them to request_log every few
// seconds, so a busy agent costs one write per flush, not one per request.
// shortcut: counts not yet flushed are lost when the server stops (at most
// requestLogFlush of them); flush on shutdown if they ever matter.
type requestLog struct {
	mu     sync.Mutex
	counts map[requestKey]*store.RequestCount
}

type requestKey struct {
	day                  string
	agent, route, client string
	status               int
}

const requestLogFlush = 5 * time.Second

// requestLogDays is how long request counts are kept.
const requestLogDays = 90

// Only the presence of results crosses the handler boundary. Never inspect
// the response body or retain a query, memory ID or prompt here.
func recordSearchOutcome(w http.ResponseWriter, results int) {
	if sw, ok := w.(*statusWriter); ok {
		matched := results > 0
		sw.searchMatched = &matched
	}
}

func (l *requestLog) record(a Agent, r *http.Request, sw *statusWriter, started, at time.Time) {
	status := sw.status
	route := r.Pattern
	if route == "" {
		route = r.Method + " unmatched"
	}
	day := at.UTC().Truncate(24 * time.Hour)
	k := requestKey{day: day.Format(time.DateOnly), agent: a.ID, route: route, client: clientOf(a, r), status: status}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.counts == nil {
		l.counts = map[requestKey]*store.RequestCount{}
	}
	c := l.counts[k]
	if c == nil {
		c = &store.RequestCount{Day: day, AgentID: k.agent, Route: route, Status: status, Client: k.client}
		l.counts[k] = c
	}
	c.Count++
	if at.After(c.LastAt) {
		c.LastAt = at
	}
	switch route {
	case "GET /search", "GET /search/temporal", "POST /memory", "POST /memories/batch":
		c.TimedCount++
		c.ElapsedUS += max(0, at.Sub(started).Microseconds())
		if c.FirstObservedAt == nil || at.Before(*c.FirstObservedAt) {
			c.FirstObservedAt = &at
		}
		if status >= 200 && status < 300 && sw.searchMatched != nil {
			c.SearchSamples++
			if *sw.searchMatched {
				c.SearchMatches++
				if c.LastMatchAt == nil || at.After(*c.LastMatchAt) {
					c.LastMatchAt = &at
				}
			}
		}
	}
}

func (l *requestLog) take() []store.RequestCount {
	l.mu.Lock()
	defer l.mu.Unlock()
	rows := make([]store.RequestCount, 0, len(l.counts))
	for _, c := range l.counts {
		rows = append(rows, *c)
	}
	l.counts = nil
	return rows
}

// clientOf says how a request authenticated and what sent it: the first
// product token of the User-Agent ("python-httpx/0.27" → "python-httpx").
func clientOf(a Agent, r *http.Request) string {
	ua := r.Header.Get("User-Agent")
	if i := strings.IndexAny(ua, "/ ("); i >= 0 {
		ua = ua[:i]
	}
	if len(ua) > 40 {
		ua = ua[:40]
	}
	if ua == "" {
		return a.Via
	}
	return a.Via + " · " + ua
}

// FlushRequestLog writes the request counts gathered so far.
func (s *Server) FlushRequestLog(ctx context.Context) {
	if err := s.store.AddRequestCounts(ctx, s.requests.take()); err != nil && ctx.Err() == nil {
		slog.Warn("request log", "err", err)
	}
}

// RunRequestLog flushes request counts every few seconds until ctx ends.
func (s *Server) RunRequestLog(ctx context.Context) {
	t := time.NewTicker(requestLogFlush)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.FlushRequestLog(ctx)
		}
	}
}
