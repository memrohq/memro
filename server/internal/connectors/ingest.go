// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package connectors

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/memrohq/memro/server/extension"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/extract"
	"github.com/memrohq/memro/server/internal/hooks"
	"github.com/memrohq/memro/server/internal/metrics"
)

// item is one external thing rendered as text, ready to become memories.
type item struct {
	Key      string // unique within the connection
	SourceID string
	// Header goes in front of every chunk so each memory says where it came
	// from, e.g. "[Slack #eng · 2026-10-20]".
	Header    string
	Body      string
	Type      domain.MemoryType
	EventDate *time.Time
	// Version is the provider edit time. It can differ from the event
	// date (e.g. the date an issue was opened).
	Version time.Time
	Meta    map[string]any
}

// quotaError stops a sync: the agent cannot store more memories.
type quotaError struct{ msg string }

func (e *quotaError) Error() string { return e.msg }

type chunk struct {
	content, hash string
}

func hashOf(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:16])
}

func (it *item) chunks() []chunk {
	parts := extract.ChunkText(it.Body, extract.DefaultChunkSize, extract.DefaultChunkOverlap)
	out := make([]chunk, 0, len(parts))
	for _, p := range parts {
		c := p
		if it.Header != "" {
			c = it.Header + "\n" + p
		}
		out = append(out, chunk{c, hashOf(c)})
	}
	return out
}

type storedMemory struct {
	id   uuid.UUID
	hash string
}

// storeItem makes the item's memories match its current content. Only
// chunks that changed are deleted or inserted, so unchanged text keeps its
// memory and embedding. A chunk the user deleted is not stored again unless
// its text changes.
func (m *Manager) storeItem(ctx context.Context, c *conn, it item) error {
	ctx = db.WithRLSScope(ctx, c.TenantID, c.AgentID, nil)
	meta := map[string]any{"source": c.Provider, "connector": true, "connection_id": c.ID.String()}
	for k, v := range it.Meta {
		meta[k] = v
	}
	metaJSON, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	chunks := it.chunks()
	hashes := make([]string, len(chunks))
	for i, ch := range chunks {
		hashes[i] = ch.hash
	}
	contentHash := hashOf(strings.Join(hashes, ",") + "|" + string(it.Type) + "|" + string(metaJSON))

	tx, err := m.deps.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := scopeConnection(ctx, tx, c); err != nil {
		return err
	}

	prev, err := lockItem(ctx, tx, c.ID, it.Key, it.SourceID)
	if err != nil {
		return err
	}
	if prev.stale(it.Version, false) {
		return nil
	}
	if prev.hash == contentHash && !prev.deleted && prev.source == it.SourceID && !it.Version.After(prev.version) {
		return tx.Commit(ctx)
	}
	// Advance the fence even if a newer edit rendered identical text.
	if prev.hash == contentHash && !prev.deleted {
		if _, err := tx.Exec(ctx, `UPDATE connector_items SET source_id=$3, source_version=$4 WHERE connection_id=$1 AND item_key=$2`, c.ID, it.Key, it.SourceID, nullableTime(it.Version)); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}

	existing, err := itemMemories(ctx, tx, c.ID, it.Key)
	if err != nil {
		return err
	}
	byHash := map[string][]uuid.UUID{}
	present := map[string]bool{}
	for _, e := range existing {
		byHash[e.hash] = append(byHash[e.hash], e.id)
		present[e.hash] = true
	}
	deletedByUser := map[string]bool{}
	for _, h := range prev.chunks {
		if !present[h] {
			deletedByUser[h] = true
		}
	}

	var insert []chunk
	for _, ch := range chunks {
		if ids := byHash[ch.hash]; len(ids) > 0 {
			byHash[ch.hash] = ids[1:]
			continue
		}
		if deletedByUser[ch.hash] {
			continue
		}
		insert = append(insert, ch)
	}
	var remove []uuid.UUID
	for _, ids := range byHash {
		remove = append(remove, ids...)
	}

	if net := len(insert) - len(remove); net > 0 {
		// One agent's connectors sync in parallel: hold the agent's lock across count and insert.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('memory-quota:' || $1::text, 0))`, c.AgentID); err != nil {
			return err
		}
		var current int
		if err := tx.QueryRow(ctx, `SELECT COUNT(*) FROM memories WHERE agent_id = $1`, c.AgentID).Scan(&current); err != nil {
			return err
		}
		if err := m.deps.Quota.AllowMemoryWrite(ctx, c.TenantID, c.AgentID, current, net); err != nil {
			if errors.Is(err, extension.ErrQuotaExceeded) {
				return &quotaError{err.Error()}
			}
			return err
		}
	}

	if len(remove) > 0 {
		if _, err := tx.Exec(ctx, `DELETE FROM memories WHERE id = ANY($1) AND connection_id = $2`, remove, c.ID); err != nil {
			return err
		}
	}
	now := m.now().UTC()
	created := make([]domain.Memory, 0, len(insert))
	for _, ch := range insert {
		tags := append(extract.Entities(ch.content), ReferenceTags(ch.content)...)
		mem := domain.Memory{ID: uuid.New(), AgentID: c.AgentID, TenantID: c.TenantID, Content: ch.content,
			MemoryType: it.Type, Visibility: domain.Private, CreatedAt: now, DocumentDate: now, EventDate: it.EventDate,
			LastAccessedAt: now, Confidence: 1, EntityTags: tags, RelationshipTypes: []string{},
			Metadata: metaJSON}
		created = append(created, mem)
	}
	// Keep a single INSERT for the common one-chunk item. Larger items
	// use one COPY so each item has only one insert transition table.
	if len(created) == 1 {
		mem := created[0]
		if _, err := tx.Exec(ctx, `INSERT INTO memories (id, agent_id, tenant_id, content, memory_type, visibility,
				created_at, document_date, event_date, is_atomic, entity_tags, relationship_types, access_count,
				confidence, last_accessed_at, metadata, connection_id, source_item)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,false,$10,$11,0,$12,$13,$14,$15,$16)`,
			mem.ID, mem.AgentID, mem.TenantID, mem.Content, string(mem.MemoryType), string(mem.Visibility),
			mem.CreatedAt, mem.DocumentDate, mem.EventDate, mem.EntityTags, mem.RelationshipTypes, mem.Confidence,
			mem.LastAccessedAt, metaJSON, c.ID, it.Key); err != nil {
			return err
		}
	} else if len(created) > 1 {
		err := db.InsertMemoryRows(ctx, tx, []string{
			"id", "agent_id", "tenant_id", "content", "memory_type", "visibility", "created_at",
			"document_date", "event_date", "is_atomic", "entity_tags", "relationship_types", "access_count",
			"confidence", "last_accessed_at", "metadata", "connection_id", "source_item",
		}, len(created), func(i int) []any {
			mem := &created[i]
			return []any{mem.ID, mem.AgentID, mem.TenantID, mem.Content, string(mem.MemoryType), string(mem.Visibility),
				mem.CreatedAt, mem.DocumentDate, mem.EventDate, mem.IsAtomic, mem.EntityTags, mem.RelationshipTypes,
				mem.AccessCount, mem.Confidence, mem.LastAccessedAt, metaJSON, c.ID, it.Key}
		})
		if err != nil {
			return err
		}
	}
	// Chunks whose text did not change keep their memory; bring their
	// metadata (state, counts) up to date.
	if _, err := tx.Exec(ctx, `UPDATE memories SET metadata = $3 WHERE connection_id = $1 AND source_item = $2
		AND metadata IS DISTINCT FROM $3::jsonb`, c.ID, it.Key, metaJSON); err != nil {
		return err
	}
	if len(created) > 0 {
		_ = m.linkCrossReferences(ctx, tx, c, created)
	}
	if _, err := tx.Exec(ctx, `UPDATE connector_items SET content_hash = $3, chunk_hashes = $4, updated_at = NOW(), source_id=$5, source_version=$6, deleted=false
		WHERE connection_id = $1 AND item_key = $2`, c.ID, it.Key, contentHash, hashes, it.SourceID, nullableTime(it.Version)); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	m.afterWrite(ctx, c, created, len(remove))
	return nil
}

// Deleting and writing compete for the same row lock. Leave only a
// tombstone so an old page cannot recreate the item, even after a restart.
func (m *Manager) removeItem(ctx context.Context, c *conn, key string) error {
	return m.removeItemAt(ctx, c, key, m.now())
}

func (m *Manager) removeItemAt(ctx context.Context, c *conn, key string, at time.Time) error {
	ctx = db.WithRLSScope(ctx, c.TenantID, c.AgentID, nil)
	tx, err := m.deps.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := scopeConnection(ctx, tx, c); err != nil {
		return err
	}
	n, err := deleteItem(ctx, tx, c.ID, key, at)
	if err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	m.afterWrite(ctx, c, nil, n)
	return nil
}

func deleteItem(ctx context.Context, tx pgx.Tx, id uuid.UUID, key string, at time.Time) (int, error) {
	prev, err := lockItem(ctx, tx, id, key, "")
	if err != nil {
		return 0, err
	}
	if prev.stale(at, true) {
		return 0, nil
	}
	if _, err := tx.Exec(ctx, `UPDATE connector_items SET deleted = true, source_version = $3,
		content_hash = '', chunk_hashes = '{}', document = NULL, updated_at = NOW()
		WHERE connection_id = $1 AND item_key = $2`, id, key, nullableTime(at)); err != nil {
		return 0, err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM memories WHERE connection_id=$1 AND source_item=$2`, id, key)
	return int(tag.RowsAffected()), err
}

func (m *Manager) afterWrite(ctx context.Context, c *conn, created []domain.Memory, removed int) {
	if len(created) == 0 && removed == 0 {
		return
	}
	for _, mem := range created {
		m.deps.Indexer.Enqueue(mem.ID, mem.AgentID, mem.TenantID, mem.Content)
	}
	if m.deps.Invalidate != nil {
		m.deps.Invalidate(c.AgentID)
	}
	metrics.MemoriesCreated.Add(float64(len(created)))
	metrics.MemoriesDeleted.Add(float64(removed))
	metrics.ConnectorMemories.WithLabelValues(c.Provider, "created").Add(float64(len(created)))
	metrics.ConnectorMemories.WithLabelValues(c.Provider, "deleted").Add(float64(removed))
	if len(created) == 0 {
		return
	}
	if m.deps.Usage != nil {
		var tokens int64
		for _, mem := range created {
			tokens += extension.EstimateTokens(mem.Content)
		}
		for metric, v := range map[string]int64{extension.MetricMemoriesStored: int64(len(created)), extension.MetricStoredTokens: tokens} {
			if err := m.deps.Usage.Record(ctx, extension.UsageEvent{TenantID: c.TenantID, AgentID: c.AgentID,
				Metric: metric, Value: v}); err != nil {
				slog.Warn("record connector usage", "err", err)
			}
		}
	}
	if urls, err := m.deps.Store.GetHooks(ctx, c.AgentID, "memory_created"); err == nil && len(urls) > 0 {
		for _, mem := range created {
			hooks.Notify(urls, "memory_created", map[string]any{
				"event": "memory_created", "memory_id": mem.ID, "agent_id": mem.AgentID,
				"content": mem.Content, "memory_type": mem.MemoryType, "source": c.Provider,
			})
		}
	}
}

type itemState struct {
	hash, source string
	chunks       []string
	version      time.Time
	deleted      bool
}

func nullableTime(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

// Postgres stores microseconds. A delete wins a tie, but allow same-timestamp
// metadata and comment changes on live items (some APIs have coarse clocks).
func (p itemState) stale(at time.Time, deleting bool) bool {
	at = at.Truncate(time.Microsecond)
	return at.Before(p.version) || (!deleting && p.deleted && !at.After(p.version))
}

// Do not move the source until the version check succeeds. In particular
// an old poll of a moved page cannot pull it back into its former source.
func lockItem(ctx context.Context, tx pgx.Tx, connID uuid.UUID, key, sourceID string) (itemState, error) {
	var p itemState
	if _, err := tx.Exec(ctx, `INSERT INTO connector_items (connection_id, item_key, source_id) VALUES ($1, $2, $3)
		ON CONFLICT (connection_id, item_key) DO NOTHING`, connID, key, sourceID); err != nil {
		return p, err
	}
	var version *time.Time
	err := tx.QueryRow(ctx, `SELECT content_hash, chunk_hashes, source_id, source_version, deleted FROM connector_items
		WHERE connection_id = $1 AND item_key = $2 FOR UPDATE`, connID, key).Scan(&p.hash, &p.chunks, &p.source, &version, &p.deleted)
	if version != nil {
		p.version = *version
	}
	return p, err
}

// storedMeta returns the metadata of an item's stored memories, or nil.
func (m *Manager) storedMeta(ctx context.Context, c *conn, key string) (map[string]any, error) {
	ctx = db.WithRLSScope(ctx, c.TenantID, c.AgentID, nil)
	var meta map[string]any
	err := m.deps.Store.RLS.QueryRow(ctx, `SELECT metadata FROM memories WHERE connection_id = $1 AND source_item = $2 LIMIT 1`,
		c.ID, key).Scan(&meta)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return meta, err
}

func itemMemories(ctx context.Context, tx pgx.Tx, connID uuid.UUID, key string) ([]storedMemory, error) {
	rows, err := tx.Query(ctx, `SELECT id, content FROM memories WHERE connection_id = $1 AND source_item = $2`, connID, key)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []storedMemory
	for rows.Next() {
		var id uuid.UUID
		var content string
		if err := rows.Scan(&id, &content); err != nil {
			return nil, err
		}
		out = append(out, storedMemory{id, hashOf(content)})
	}
	return out, rows.Err()
}

// A webhook delivery can cover multiple accounts. Bind each connection's
// owner inside the same transaction as its receipt and memory changes.
func scopeConnection(ctx context.Context, tx pgx.Tx, c *conn) error {
	_, err := tx.Exec(ctx, `SELECT set_config('memro.tenant_id',$1,true), set_config('memro.agent_id',$2,true), set_config('memro.team_id','',true)`, c.TenantID.String(), c.AgentID)
	return err
}
