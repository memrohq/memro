// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type DuplicatePair struct {
	Older      uuid.UUID `json:"older_id"`
	OlderText  string    `json:"older_text"`
	Newer      uuid.UUID `json:"newer_id"`
	NewerText  string    `json:"newer_text"`
	Similarity float64   `json:"similarity"`
}

// Search only the caller's own plain private notes. Use the configured
// model's stored vectors. No embedding requests or cross-model comparisons.
// CASE prevents pgvector from evaluating unequal dimensions in any plan.
const reviewPairs = `SELECT o.id, o.content, n.id, n.content,
  1 - (x.embedding <=> y.embedding) AS similarity
 FROM memories n
 JOIN memory_embeddings y ON y.memory_id=n.id AND y.tenant_id=n.tenant_id AND y.agent_id=n.agent_id AND y.model=$4
 JOIN memories o ON o.tenant_id=n.tenant_id AND o.agent_id=n.agent_id
  AND o.project_id IS NOT DISTINCT FROM n.project_id
  AND o.memory_type=n.memory_type AND o.visibility=n.visibility
  AND COALESCE(o.topics,'{}')=COALESCE(n.topics,'{}')
  AND COALESCE(o.is_atomic,false)=COALESCE(n.is_atomic,false)
  AND (o.created_at,o.id)<(n.created_at,n.id)
 JOIN memory_embeddings x ON x.memory_id=o.id AND x.tenant_id=o.tenant_id AND x.agent_id=o.agent_id AND x.model=y.model
 WHERE n.id=$1 AND n.agent_id=$2 AND n.tenant_id=$3 AND n.visibility='private'
  AND n.team_id IS NULL AND o.team_id IS NULL
  AND n.asset_url IS NULL AND o.asset_url IS NULL AND n.file_id IS NULL AND o.file_id IS NULL
  AND COALESCE(n.metadata->>'source','') <> 'memro-skill'
  AND COALESCE(o.metadata->>'source','') <> 'memro-skill'
  AND COALESCE(n.fact_status,'') NOT IN ('superseded','planned','cancelled')
  AND COALESCE(o.fact_status,'') NOT IN ('superseded','planned','cancelled')
  AND (n.valid_from IS NULL OR n.valid_from<=now()) AND (o.valid_from IS NULL OR o.valid_from<=now())
  AND (n.valid_until IS NULL OR n.valid_until>now()) AND (o.valid_until IS NULL OR o.valid_until>now())
  AND CASE WHEN vector_dims(x.embedding)=vector_dims(y.embedding)
           THEN (x.embedding <=> y.embedding) <= 0.05 ELSE false END`

func (s *Store) ReviewDuplicates(ctx context.Context, newest uuid.UUID, agent string, tenant uuid.UUID, model string) ([]DuplicatePair, error) {
	ctx = memoryScope(ctx, tenant, agent)
	rows, err := s.RLS.Query(ctx, reviewPairs+" ORDER BY similarity DESC, o.id LIMIT 20", newest, agent, tenant, model)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[DuplicatePair])
}

// Re-evaluate both IDs under lock, including ownership and model, then use
// the normal restorable archive. A concurrent change never substitutes a pair.
func (s *Store) MergeDuplicate(ctx context.Context, newest, older uuid.UUID, agent string, tenant uuid.UUID, model string) (bool, error) {
	ctx = memoryScope(ctx, tenant, agent)
	tx, err := s.RLS.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var p DuplicatePair
	err = tx.QueryRow(ctx, reviewPairs+" AND o.id=$5 FOR UPDATE OF n,o,x,y", newest, agent, tenant, model, older).Scan(&p.Older, &p.OlderText, &p.Newer, &p.NewerText, &p.Similarity)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	row, _, err := archiveMemory(ctx, tx, older, agent, tenant, agent, "Confirmed duplicate of "+newest.String())
	if err != nil || row == nil {
		return false, err
	}
	if err = tx.Commit(ctx); err != nil {
		return false, err
	}
	return true, nil
}
