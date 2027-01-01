// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/metrics"
)

// Two independent shortlists prevent a busy keyword from crowding out
// semantic neighbours. Only the existing linker can decide supersession.
const neighbourSQL = `
WITH eligible AS NOT MATERIALIZED (
 SELECT m.* FROM memories m
 WHERE m.agent_id=$1 AND m.tenant_id=$2 AND m.id<>$3
 AND m.project_id IS NOT DISTINCT FROM $7::text AND m.team_id IS NOT DISTINCT FROM $8::uuid
 AND (m.fact_status IS NULL OR m.fact_status='confirmed')
 AND COALESCE(m.confidence,1)>0.3 AND m.memory_type IN ('semantic','profile','episodic')
), words AS (
 SELECT id FROM eligible WHERE entity_tags && $4::text[] OR memro_tsv(content) @@ to_tsquery('english',NULLIF($6,''))
 ORDER BY (memro_tsv(content) @@ plainto_tsquery('english',NULLIF($9,''))) DESC, COALESCE(ts_rank(memro_tsv(content),to_tsquery('english',NULLIF($6,'')),32),0) DESC,created_at DESC,id LIMIT $5
), vectors AS (
 SELECT m.id FROM memory_embeddings src
 JOIN memory_embeddings v ON v.agent_id=$1 AND v.tenant_id=$2 AND v.dims=src.dims AND v.model=src.model
 JOIN eligible m ON m.id=v.memory_id
 WHERE src.memory_id=$3 AND src.agent_id=$1 AND src.tenant_id=$2 AND src.model=$10
 ORDER BY v.embedding <=> src.embedding LIMIT $5
)
SELECT id,content,created_at,document_date,event_date,entity_tags,valid_from,valid_until,COALESCE(fact_status,''),agent_id,project_id
FROM memories WHERE id IN (SELECT id FROM words UNION SELECT id FROM vectors) ORDER BY id`

type upkeepJob struct {
	memory     domain.Memory
	generation uuid.UUID
}

func changedMemories(ctx context.Context, tx pgx.Tx, agent string, tenant uuid.UUID, limit int) ([]upkeepJob, error) {
	// Skip busy jobs even if they fill a whole turn. Roll back the probe
	// before processing: writers must never wait on these row locks while
	// we consolidate or link. The owner advisory lock predates the savepoint.
	// Batch the probe and rollback to keep this to one round trip.
	var batch pgx.Batch
	batch.Queue("SAVEPOINT upkeep_probe")
	batch.Queue(`SELECT j.generation,m.id,m.content,m.memory_type,m.created_at,m.document_date,m.event_date,
 m.entity_tags,m.valid_from,m.valid_until,COALESCE(m.fact_status,''),m.project_id,m.team_id,COALESCE(m.confidence,1)
 FROM memory_upkeep j JOIN memories m ON m.id=j.memory_id AND m.agent_id=j.agent_id AND m.tenant_id=j.tenant_id
 WHERE j.agent_id=$1 AND j.tenant_id=$2 ORDER BY j.queued_at,j.memory_id LIMIT $3
 FOR UPDATE OF j SKIP LOCKED`, agent, tenant, limit)
	batch.Queue("ROLLBACK TO SAVEPOINT upkeep_probe")
	batch.Queue("RELEASE SAVEPOINT upkeep_probe")
	probe := tx.SendBatch(ctx, &batch)
	defer probe.Close()
	if _, err := probe.Exec(); err != nil {
		return nil, err
	}
	rows, err := probe.Query()
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var jobs []upkeepJob
	for rows.Next() {
		j := upkeepJob{}
		m := &j.memory
		m.AgentID, m.TenantID = agent, tenant
		if err := rows.Scan(&j.generation, &m.ID, &m.Content, &m.MemoryType, &m.CreatedAt, &m.DocumentDate, &m.EventDate, &m.EntityTags, &m.ValidFrom, &m.ValidUntil, &m.FactStatus, &m.ProjectID, &m.TeamID, &m.Confidence); err != nil {
			return nil, err
		}
		jobs = append(jobs, j)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return jobs, probe.Close()
}

func (e *Engine) linkChanged(ctx context.Context, tx pgx.Tx, jobs []upkeepJob, linkUntil time.Time) ([]string, error) {
	cfg := DefaultLinkerConfig()
	cfg.Enabled, cfg.UpdatesOnly = true, true
	// During a rebuild, both models can have vectors for the same fact.
	// Never combine their distance rankings into one shortlist.
	var model string
	if e.embed != nil {
		model = e.embed.Model()
	}
	seen := make(map[[2]uuid.UUID]bool)
	var patterns []string
	var sources, targets []uuid.UUID
	var scores []float32
	var metadata []string
	collect := func(newer, older uuid.UUID, score float32, meta json.RawMessage) {
		pair := [2]uuid.UUID{newer, older}
		if !seen[pair] {
			patterns = append(patterns, fmt.Sprintf("Confirmed supersession between memories %s and %s", newer, older))
			seen[pair] = true
			sources = append(sources, newer)
			targets = append(targets, older)
			scores = append(scores, score)
			metadata = append(metadata, string(meta))
		}
	}
	var ids, versions []uuid.UUID
	episodes := 0
	for i := range jobs {
		// Always attempt one job. Only acknowledge jobs that actually ran.
		if i > 0 && !linkUntil.IsZero() && !time.Now().Before(linkUntil) {
			break
		}
		m := &jobs[i].memory
		if m.MemoryType == domain.Episodic {
			episodes++
			if episodes > maxEvolveEpisodes {
				continue
			}
		}
		ids = append(ids, m.ID)
		versions = append(versions, jobs[i].generation)
		if (m.MemoryType == domain.Profile || m.MemoryType == domain.Semantic || m.MemoryType == domain.Episodic) && m.Confidence > 0.3 && candidateConfirmed(m.FactStatus, "") {
			if err := linkEntities(ctx, tx, m, cfg, collect, model); err != nil {
				return nil, err
			}
		}
	}
	// All jobs in a turn belong to one owner. Write each directed pair once,
	// even when both ends were queued or the save path already linked them.
	if len(sources) > 0 {
		owner := jobs[0].memory
		tag, err := tx.Exec(ctx, `INSERT INTO memory_relations
 (id,tenant_id,source_memory_id,target_memory_id,relation_type,confidence,metadata,created_by)
 SELECT gen_random_uuid(),$1,src,dst,'updates',score,meta::jsonb,$2
 FROM unnest($3::uuid[],$4::uuid[],$5::real[],$6::text[]) AS edges(src,dst,score,meta)
 ON CONFLICT (source_memory_id,target_memory_id,relation_type) DO NOTHING`,
			owner.TenantID, owner.AgentID, sources, targets, scores, metadata)
		if err != nil {
			return nil, err
		}
		metrics.GraphEdgesCreated.WithLabelValues("updates").Add(float64(tag.RowsAffected()))
	}
	return patterns, acknowledgeUpkeep(ctx, tx, ids, versions)
}

func acknowledgeUpkeep(ctx context.Context, tx pgx.Tx, ids, versions []uuid.UUID) error {
	// An embedding writer may already own the queue row and need locks
	// held by this transaction. Leave busy rows for the next turn and
	// acknowledge only the generation we actually processed.
	_, err := tx.Exec(ctx, `WITH ready AS MATERIALIZED (
 SELECT j.memory_id,j.generation FROM memory_upkeep j
 JOIN unnest($1::uuid[],$2::uuid[]) AS done(id,version)
 ON j.memory_id=done.id AND j.generation=done.version
 FOR UPDATE OF j SKIP LOCKED
)
DELETE FROM memory_upkeep j USING ready
 WHERE j.memory_id=ready.memory_id AND j.generation=ready.generation`, ids, versions)
	return err
}

// Round-robin by owner, with a small batch and a deadline per turn.
// Pending changes survive a restart or rollback.
func (e *Engine) RunUpkeep(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var tenant uuid.UUID
	var agent string
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		// Leave two seconds for the last lookup, relation writes and commit.
		// Manual Evolve calls have no soft cutoff.
		linkUntil := time.Now().Add(3 * time.Second)
		turn, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := e.rlspool.QueryRow(turn, `SELECT tenant_id,agent_id FROM memory_upkeep WHERE (tenant_id,agent_id)>($1,$2) ORDER BY tenant_id,agent_id LIMIT 1`, tenant, agent).Scan(&tenant, &agent)
		if err == pgx.ErrNoRows && tenant != uuid.Nil {
			// Wrap without wasting every other tick when only one owner is active.
			err = e.rlspool.QueryRow(turn, `SELECT tenant_id,agent_id FROM memory_upkeep ORDER BY tenant_id,agent_id LIMIT 1`).Scan(&tenant, &agent)
		}
		if err == pgx.ErrNoRows {
			tenant, agent = uuid.Nil, ""
			cancel()
			continue
		}
		if err == nil {
			_, err = e.evolve(turn, agent, tenant, 8, linkUntil)
		}
		cancel()
		if err != nil && ctx.Err() == nil {
			slog.Warn("memory upkeep deferred", "err", err)
		}
	}
}
