// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/memrohq/memro/server/internal/store"
)

// broker fans Postgres notifications on store.CoordinationChannel out to the
// SSE streams open on this server, so a change made through any instance
// reaches every watcher within a second.
// authChannel tells every instance to forget cached credentials.
const authChannel = "memro_auth"

type broker struct {
	pool   *pgxpool.Pool
	onAuth func() // a credential changed on some instance
	once   sync.Once
	mu     sync.Mutex
	subs   map[string]map[chan struct{}]struct{} // scope key → open streams
}

func (b *broker) subscribe(scopeKey string) (<-chan struct{}, func()) {
	return b.subscribeScopes([]string{scopeKey})
}

func (b *broker) subscribeScopes(scopeKeys []string) (<-chan struct{}, func()) {
	b.start()
	ch := make(chan struct{}, 1)
	b.mu.Lock()
	if b.subs == nil {
		b.subs = map[string]map[chan struct{}]struct{}{}
	}
	unique := make(map[string]struct{}, len(scopeKeys))
	for _, scopeKey := range scopeKeys {
		if _, exists := unique[scopeKey]; exists {
			continue
		}
		unique[scopeKey] = struct{}{}
		if b.subs[scopeKey] == nil {
			b.subs[scopeKey] = map[chan struct{}]struct{}{}
		}
		b.subs[scopeKey][ch] = struct{}{}
	}
	b.mu.Unlock()
	return ch, func() {
		b.mu.Lock()
		for scopeKey := range unique {
			delete(b.subs[scopeKey], ch)
			if len(b.subs[scopeKey]) == 0 {
				delete(b.subs, scopeKey)
			}
		}
		b.mu.Unlock()
	}
}

func (b *broker) publish(scopeKey string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for ch := range b.subs[scopeKey] {
		select {
		case ch <- struct{}{}:
		default: // a change is already pending for this stream; one is enough
		}
	}
}

// listen holds one connection on LISTEN for the life of the process,
// reconnecting after errors. The connection is its own, outside the pool:
// a pooled one held forever would make closing the pool wait for ever.
// start runs the listener once: from boot, so credential changes reach this instance.
func (b *broker) start() {
	if b.pool != nil {
		b.once.Do(func() { go b.listen() })
	}
}

func (b *broker) listen() {
	ctx := context.Background()
	for {
		if err := b.listenOnce(ctx); err != nil {
			slog.Warn("coordination stream listener", "err", err)
		}
		time.Sleep(time.Second)
	}
}

func (b *broker) listenOnce(ctx context.Context) error {
	conn, err := pgx.ConnectConfig(ctx, b.pool.Config().ConnConfig.Copy())
	if err != nil {
		return err
	}
	defer conn.Close(context.Background())
	for _, channel := range []string{store.CoordinationChannel, authChannel} {
		if _, err := conn.Exec(ctx, "LISTEN "+channel); err != nil {
			return err
		}
	}
	// Notifications sent while reconnecting are lost: forget credentials to be safe.
	if b.onAuth != nil {
		b.onAuth()
	}
	for {
		n, err := conn.WaitForNotification(ctx)
		if err != nil {
			return err
		}
		if n.Channel == authChannel {
			if b.onAuth != nil {
				b.onAuth()
			}
			continue
		}
		b.publish(n.Payload)
	}
}

// changed tells every watcher of scopeKey's board that it changed.
func (s *Server) changed(scopeKey string) { s.publishChange(scopeKey, false) }

func (s *Server) publishChange(scopeKey string, presenceOnly bool) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := s.store.PublishCoordinationPush(ctx, scopeKey, presenceOnly); err != nil {
			slog.Warn("coordination notify", "err", err)
		}
	}()
}

const streamPing = 25 * time.Second

// GET /coordination/stream: Server-Sent Events. "change" means the board or
// the conflict log changed; clients then refetch /coordination/active or
// /coordination/events. A comment every 25 s keeps proxies from closing it.
func (s *Server) coordinationStream(w http.ResponseWriter, r *http.Request) {
	a, ok := s.coordinationReader(w, r)
	if !ok {
		return
	}
	repoID := r.URL.Query().Get("repo_id")
	scope, _, ok := s.coordinationProjectScope(w, r, a, repoID)
	if !ok {
		return
	}
	rc := http.NewResponseController(w)
	// The server's write timeout is for ordinary requests; a stream stays open.
	_ = rc.SetWriteDeadline(time.Time{})
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("X-Accel-Buffering", "no")
	ch, done := s.stream.subscribe(scope)
	defer done()

	if _, err := fmt.Fprint(w, "event: ready\ndata: {}\n\n"); err != nil || rc.Flush() != nil {
		return
	}
	ping := time.NewTicker(streamPing)
	defer ping.Stop()
	for {
		changed := false
		select {
		case <-r.Context().Done():
			return
		case <-ch:
			changed = true
		case <-ping.C:
		}
		// A stream can outlive team membership or a project assignment.
		// Close instead of switching to a different board mid-stream.
		if a.Team != nil {
			if a.UserID == nil {
				return
			}
			role, _, err := s.store.TeamAccess(r.Context(), a.Team.ID, *a.UserID)
			a.TeamRole = role
			if err != nil || !a.teamCan(permCoordView) {
				return
			}
			if current, _, ok := s.coordinationProjectScope(w, r, a, repoID); !ok || current != scope {
				return
			}
		}
		if changed {
			fmt.Fprint(w, "event: change\ndata: {}\n\n")
		} else {
			fmt.Fprint(w, ": ping\n\n")
		}
		if err := rc.Flush(); err != nil {
			return
		}
	}
}
