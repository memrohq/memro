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

func vectorQuery(q domain.SearchQuery, tenant uuid.UUID, vec []float32, model string, limit int, indexed bool) (string, []any) {
	args := []any{q.AgentID, tenant, pgvector.NewVector(vec), len(vec), limit, model}
	where := ownerClause(q, &args) + ` AND e.dims=$4 AND e.model=$6` + searchableFilter + queryFilter(q, &args) + candidateUpdatesFilter(q, &args, true)
	from := ` FROM memory_embeddings e JOIN memories m ON m.id=e.memory_id WHERE ` + where
	if !indexed {
		// The uncast expression cannot use the approximate expression index.
		return "SELECT m.id" + from + " ORDER BY e.embedding <=> $3 LIMIT $5", args
	}
	// Use constants from the supported dimension list even for generic plans.
	// Relaxed scans may emit candidates out of order. Re-sort the bounded
	// materialized result with a distinct expression (also required on PG17).
	return fmt.Sprintf(`WITH nearest AS MATERIALIZED (
 SELECT m.id, e.embedding::vector(%[1]d) <=> $3::vector AS distance %[2]s
 AND e.dims=%[1]d AND vector_dims(e.embedding)=%[1]d
 ORDER BY e.embedding::vector(%[1]d) <=> $3::vector LIMIT $5
 ) SELECT id FROM nearest ORDER BY distance + 0`, len(vec), from), args
}

// Cache only a successful capability check. A cancelled first request
// must not permanently disable indexing. Migrations run before startup.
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

func (e *Engine) queryVectors(ctx context.Context, q domain.SearchQuery, tenant uuid.UUID, vec []float32, limit int, indexed bool) ([]uuid.UUID, error) {
	sql, args := vectorQuery(q, tenant, vec, e.embed.Model(), limit, indexed)
	if !indexed {
		rows, err := e.pool.Query(ctx, sql, args...)
		if err != nil {
			return nil, fmt.Errorf("semantic search: %w", err)
		}
		return pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	}
	// SET LOCAL applies only to this batch's implicit transaction.
	batch := &pgx.Batch{}
	batch.Queue("SET LOCAL hnsw.iterative_scan = relaxed_order")
	batch.Queue(sql, args...)
	results := e.pool.SendBatch(ctx, batch)
	defer results.Close()
	if _, err := results.Exec(); err != nil {
		return nil, err
	}
	rows, err := results.Query()
	if err != nil {
		return nil, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
	if err != nil {
		return nil, err
	}
	return ids, results.Close()
}
