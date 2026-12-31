// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/pgvector/pgvector-go"

	"github.com/memrohq/memro/server/internal/domain"
)

// pgvector indexes ordinary vectors up to 2,000 dimensions. Keep exact
// search for custom dimensions and 3,072-dimensional full-precision models.
func indexedDimension(n int) bool { return n == 512 || n == 1024 || n == 1536 }

// SetHNSWMinDocuments opts into approximate recall at startup. Leave it
// disabled until the deployment has compared recall against exact neighbors.
func (e *Engine) SetHNSWMinDocuments(n int) { e.hnswMinDocuments = n }

// SetHNSWHalfvec selects the optional half-precision candidate index at
// startup. It never enables approximate reads on its own.
func (e *Engine) SetHNSWHalfvec(enabled bool) { e.hnswHalfvec = enabled }

func (e *Engine) useHNSW(ctx context.Context, q domain.SearchQuery, tenant uuid.UUID, dims int) bool {
	if e.hnswMinDocuments <= 0 || q.Team != nil || q.MemoryType != "" || q.FactStatus != "" || q.ValidAt != nil || !indexedDimension(dims) || !e.iterativeScans(ctx) {
		return false
	}
	// Reuse the BM25 document counters. A large account may have a tiny
	// project, and project queries also see global memories.
	const size = `SELECT COALESCE(sum(documents),0) >= $3 FROM memory_keyword_stats
 WHERE agent_id=$1 AND tenant_id=$2 AND term=''::bytea
 AND ($4::text='' OR project IN (''::bytea,memro_keyword_key($4)))`
	var large bool
	err := e.pool.QueryRow(ctx, size, q.AgentID, tenant, e.hnswMinDocuments, q.ProjectID).Scan(&large)
	return err == nil && large
}

func vectorQuery(q domain.SearchQuery, tenant uuid.UUID, vec []float32, model string, limit int, indexed bool) (string, []any) {
	return vectorCandidateQuery(q, tenant, vec, model, limit, indexed, false)
}

func vectorCandidateQuery(q domain.SearchQuery, tenant uuid.UUID, vec []float32, model string, limit int, indexed, half bool) (string, []any) {
	args := []any{q.AgentID, tenant, pgvector.NewVector(vec), len(vec), limit, model}
	where := ownerClause(q, &args) + ` AND e.dims=$4 AND e.model=$6` + searchableFilter + queryFilter(q, &args) + candidateUpdatesFilter(q, &args, true)
	from := ` FROM memory_embeddings e JOIN memories m ON m.id=e.memory_id WHERE ` + where
	if !indexed {
		// The uncast expression cannot use the approximate expression index.
		return "SELECT m.id,COALESCE(m.author_type IN ('user','verifier'),false),e.embedding <=> $3 AS distance" + from + " ORDER BY e.embedding <=> $3 LIMIT $5", args
	}
	if half {
		// The vector parameter and stored column remain full precision. Only
		// rank the shortlist in half precision, then rescore the original vectors.
		// Keep the dimensions literal so generic plans can use the partial index.
		return fmt.Sprintf(`WITH nearest AS MATERIALIZED (
 SELECT m.id,COALESCE(m.author_type IN ('user','verifier'),false) AS trusted,e.embedding %[2]s
 AND e.dims=%[1]d AND vector_dims(e.embedding)=%[1]d
 ORDER BY e.embedding::halfvec(%[1]d) <=> $3::vector::halfvec(%[1]d) LIMIT ($5 * 2)
 ) SELECT id,trusted,embedding <=> $3::vector AS distance FROM nearest ORDER BY distance LIMIT $5`, len(vec), from), args
	}
	// Use constants from the supported dimension list even for generic plans.
	// Relaxed scans may emit candidates out of order. Re-sort the bounded
	// materialized result with a distinct expression (also required on PG17).
	return fmt.Sprintf(`WITH nearest AS MATERIALIZED (
 SELECT m.id,COALESCE(m.author_type IN ('user','verifier'),false) AS trusted, e.embedding::vector(%[1]d) <=> $3::vector AS distance %[2]s
 AND e.dims=%[1]d AND vector_dims(e.embedding)=%[1]d
 ORDER BY e.embedding::vector(%[1]d) <=> $3::vector LIMIT $5
 ) SELECT id,trusted,distance FROM nearest ORDER BY distance + 0`, len(vec), from), args
}

// Cache only a successful capability check. A cancelled first request
// must not permanently disable indexing. Enable the feature only after building the optional indexes.
func (e *Engine) iterativeScans(ctx context.Context) bool {
	if enabled := e.iterative.Load(); enabled != nil {
		return *enabled
	}
	var enabled bool
	err := e.pool.QueryRow(ctx, `SELECT string_to_array(substring(extversion FROM '^[0-9]+[.][0-9]+'), '.')::int[] >= ARRAY[0,8]
 FROM pg_extension WHERE extname='vector'`).Scan(&enabled)
	if err != nil {
		return false
	}
	e.iterative.Store(&enabled)
	return enabled
}

func (e *Engine) queryVectors(ctx context.Context, q domain.SearchQuery, tenant uuid.UUID, vec []float32, limit int, indexed bool, trusted map[uuid.UUID]bool) ([]uuid.UUID, bool, error) {
	if indexed && e.hnswHalfvec {
		// A zero query or a component outside the finite half range needs
		// the original vector path, even when the owner crosses the threshold.
		usable := false
		for _, x := range vec {
			if x > 65504 || x < -65504 {
				usable = false
				break
			}
			if x >= 0x1p-24 || x <= -0x1p-24 {
				usable = true
			}
		}
		if !usable {
			return nil, false, nil
		} // semanticIDs retries short pages exactly
	}
	sql, args := vectorCandidateQuery(q, tenant, vec, e.embed.Model(), limit, indexed, e.hnswHalfvec)
	if !indexed {
		rows, err := e.pool.Query(ctx, sql, args...)
		if err != nil {
			return nil, false, fmt.Errorf("semantic search: %w", err)
		}
		return vectorIDs(rows, trusted)
	}
	// The batch shares one implicit transaction. A local set_config avoids
	// the warning emitted by SET LOCAL outside an explicit BEGIN.
	batch := &pgx.Batch{}
	batch.Queue("SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true)")
	batch.Queue(sql, args...)
	results := e.pool.SendBatch(ctx, batch)
	defer results.Close()
	if _, err := results.Exec(); err != nil {
		return nil, false, err
	}
	rows, err := results.Query()
	if err != nil {
		return nil, false, err
	}
	ids, positive, err := vectorIDs(rows, trusted)
	if err != nil {
		return nil, false, err
	}
	return ids, positive, results.Close()
}

// Prefer supported facts only on distance ties, after the bounded index
// scan. A second ORDER BY key inside nearest would prevent HNSW use.
func vectorIDs(rows pgx.Rows, trusted map[uuid.UUID]bool) ([]uuid.UUID, bool, error) {
	var positive bool
	distances := make(map[uuid.UUID]float64)
	ids, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (uuid.UUID, error) {
		var id uuid.UUID
		var supported bool
		var distance float64
		if err := row.Scan(&id, &supported, &distance); err != nil {
			return id, err
		}
		positive = positive || distance < 1
		trusted[id] = supported
		distances[id] = distance
		return id, nil
	})
	if err != nil {
		return nil, false, err
	}
	preferEvidence(ids, distances, trusted)
	return ids, positive, nil
}
