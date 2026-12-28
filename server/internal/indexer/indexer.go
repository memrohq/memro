// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package indexer embeds memories in the background and keeps the knowledge
// graph tidy.
package indexer

import (
	"context"
	"log/slog"
	"maps"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/metrics"
	"github.com/memrohq/memro/server/internal/store"
)

const (
	batchSize     = 100
	flushInterval = 200 * time.Millisecond
	queueCapacity = 10_000
	workers       = 4
	backfillEvery = 2 * time.Minute
)

type task struct {
	memoryID uuid.UUID
	agentID  string
	tenantID uuid.UUID
	content  string
}

// Indexer batches embedding requests. Memories that fail to embed (or are
// dropped when the queue is full) are picked up by the periodic backfill,
// so nothing is lost permanently.
type Indexer struct {
	store    *store.Store
	provider *embed.Provider
	queue    chan task
	wg       sync.WaitGroup

	// Count queued, buffered and in-flight writes. Direct edits can overlap
	// an older write to the same memory. Only backfill skips outstanding IDs.
	mu       sync.Mutex
	pending  map[uuid.UUID]int
	scanning map[uuid.UUID]int // jobs accepted while a backfill snapshot is outstanding
	after    *uuid.UUID        // owned by the single backfill loop

	// OnIndexed, if set, is called with each agent whose memories just got
	// embeddings, so cached search results that predate them are dropped.
	OnIndexed func(agentID string)
}

func New(s *store.Store, p *embed.Provider) *Indexer {
	return &Indexer{store: s, provider: p, queue: make(chan task, queueCapacity), pending: make(map[uuid.UUID]int)}
}

func (ix *Indexer) Enqueue(memoryID uuid.UUID, agentID string, tenantID uuid.UUID, content string) {
	ix.enqueue(task{memoryID, agentID, tenantID, content}, false)
}

func (ix *Indexer) enqueue(t task, backfill bool) bool {
	if !ix.provider.Enabled() {
		return false
	}
	ix.mu.Lock()
	if backfill && ix.pending[t.memoryID] > 0 {
		ix.mu.Unlock()
		return false
	}
	select {
	case ix.queue <- t:
		ix.pending[t.memoryID]++
		if ix.scanning != nil {
			// Never grow a snapshot indefinitely if a database read stalls.
			// Discard it and retry the same cursor on the next tick.
			if len(ix.scanning) >= 2*queueCapacity {
				ix.scanning = nil
			} else {
				ix.scanning[t.memoryID] = 1
			}
		}
		ix.mu.Unlock()
		metrics.EmbeddingQueue.Inc()
		return true
	default:
		ix.mu.Unlock()
		slog.Warn("embedding queue full; memory will be embedded by backfill", "memory_id", t.memoryID)
		return false
	}
}

// Run processes the queue until ctx is cancelled.
func (ix *Indexer) Run(ctx context.Context) {
	if !ix.provider.Enabled() {
		slog.Warn("no embedding API key configured; semantic search disabled, keyword search only")
		return
	}
	batches := make(chan []task)
	for range workers {
		ix.wg.Add(1)
		go func() {
			defer ix.wg.Done()
			for b := range batches {
				ix.process(ctx, b)
			}
		}()
	}

	// A slow sweep must not stall the live queue or its flush timer.
	ix.wg.Add(1)
	go func() {
		defer ix.wg.Done()
		ticker := time.NewTicker(backfillEvery)
		defer ticker.Stop()
		for ctx.Err() == nil {
			ix.backfill(ctx)
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	flush := time.NewTicker(flushInterval)
	defer flush.Stop()

	// Keep CPU work per deadline bounded. A batch of 100 long exchanges
	// can time out before any vectors are committed on the local model.
	local := ix.provider.LocalBGE()
	var pendingBytes int
	var pending []task
	send := func() {
		if len(pending) > 0 {
			batches <- pending
			pending = nil
			pendingBytes = 0
		}
	}
	for {
		select {
		case <-ctx.Done():
			close(batches)
			ix.wg.Wait()
			return
		case t := <-ix.queue:
			if local && pendingBytes+len(t.content) > 8192 {
				send()
			}
			pending = append(pending, t)
			pendingBytes += len(t.content)
			if len(pending) >= batchSize {
				send()
			}
		case <-flush.C:
			send()
		}
	}
}

func (ix *Indexer) process(ctx context.Context, tasks []task) {
	defer metrics.EmbeddingQueue.Sub(float64(len(tasks)))
	ix.embed(ctx, tasks)
	ix.mu.Lock()
	for _, t := range tasks {
		ix.pending[t.memoryID]--
		if ix.pending[t.memoryID] == 0 {
			delete(ix.pending, t.memoryID)
		}
	}
	ix.mu.Unlock()
}

// embed embeds a batch; if the provider refuses it, each half is tried on its own,
// so one oversize or rejected memory can't hold back everyone else's.
func (ix *Indexer) embed(ctx context.Context, tasks []task) {
	texts := make([]string, len(tasks))
	for i, t := range tasks {
		texts[i] = t.content
	}
	cctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	vecs, err := ix.provider.EmbedBatch(cctx, texts)
	// Only a refusal of the input is split; rate limits and outages wait for backfill.
	if err != nil && len(tasks) > 1 && embed.Rejected(err) {
		half := len(tasks) / 2
		ix.embed(ctx, tasks[:half])
		ix.embed(ctx, tasks[half:])
		return
	}
	if err != nil {
		metrics.EmbeddingFailures.Inc()
		slog.Error("embedding failed; will retry on backfill", "size", len(tasks), "err", err)
		return
	}
	indexed := map[string]bool{}
	for i, t := range tasks {
		if err := ix.store.UpsertEmbedding(cctx, t.memoryID, t.tenantID, t.agentID, ix.provider.Model(), vecs[i]); err != nil {
			slog.Error("store embedding failed", "memory_id", t.memoryID, "err", err)
			continue
		}
		indexed[t.agentID] = true
	}
	if ix.OnIndexed != nil {
		for agentID := range indexed {
			ix.OnIndexed(agentID)
		}
	}
}

// backfill queues memories that have no embedding for the current model.
func (ix *Indexer) backfill(ctx context.Context) {
	// A worker can finish between the database snapshot and enqueue.
	// Keep its ID for this scan, without holding the mutex across I/O.
	limit := min(batchSize*10, cap(ix.queue)-len(ix.queue))
	if limit == 0 {
		return
	}
	ix.mu.Lock()
	busy := maps.Clone(ix.pending)
	ix.scanning = busy
	ix.mu.Unlock()
	scanCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	// Look ahead once so a full final page wraps without a wasted tick.
	pending, err := ix.store.MemoriesNeedingEmbeddingAfter(scanCtx, ix.provider.Model(), ix.after, limit+1)
	ix.mu.Lock()
	discard := ix.scanning == nil
	ix.scanning = nil
	ix.mu.Unlock()
	if err != nil {
		if ctx.Err() == nil {
			slog.Error("embedding backfill query failed", "err", err)
		}
		return
	}
	if discard || ctx.Err() != nil {
		return
	}
	// Advance even past busy or failing jobs. Wrap after the final page
	// so retries and concurrent inserts behind the cursor are revisited.
	ix.after = nil
	if len(pending) > limit {
		pending = pending[:limit]
		last := pending[limit-1].MemoryID
		ix.after = &last
	}
	queued := 0
	for _, p := range pending {
		if busy[p.MemoryID] == 0 && ix.enqueue(task{p.MemoryID, p.AgentID, p.TenantID, p.Content}, true) {
			queued++
		}
	}
	if queued > 0 {
		slog.Info("queued memories for embedding backfill", "count", queued)
	}
}

// RunGraphMaintenance refreshes memories.relationship_types and prunes weak
// or decayed relations every 5 minutes.
func RunGraphMaintenance(ctx context.Context, s *store.Store) {
	t := time.NewTicker(5 * time.Minute)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		bypass := db.WithRLSBypass(ctx, "system:memro", "refreshing derived relationship types")
		if _, err := s.RLS.Exec(bypass, `UPDATE memories m SET relationship_types = COALESCE(r.types, '{}')
			FROM (SELECT target_memory_id AS id, ARRAY_AGG(DISTINCT relation_type) AS types
			      FROM memory_relations GROUP BY target_memory_id) r
			WHERE m.id = r.id AND m.relationship_types IS DISTINCT FROM r.types`); err != nil {
			slog.Warn("relationship type refresh failed", "err", err)
		}
		// An update or derivation records history. Age only loose associations.
		if err := PruneAssociations(ctx, s); err != nil {
			slog.Warn("relation pruning failed", "err", err)
		}
	}
}

func PruneAssociations(ctx context.Context, s *store.Store) error {
	ctx = db.WithRLSBypass(ctx, "system:memro", "pruning weak associations and refreshing owner revisions")
	_, err := s.RLS.Exec(ctx, `DELETE FROM memory_relations WHERE relation_type='associated' AND
        (COALESCE(confidence,1.0)<0.2 OR
        COALESCE(confidence,1.0) - EXTRACT(EPOCH FROM (NOW()-created_at))/86400.0*0.05<0.1)`)
	return err
}
