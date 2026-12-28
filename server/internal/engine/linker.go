// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/metrics"
)

// ubiquitousEntityTags are ignored during save-time entity linking to prevent
// non-specific star-graphs from chat turns.
var ubiquitousEntityTags = map[string]bool{
	"user": true, "assistant": true, "ai": true, "human": true, "system": true,
	"chat": true, "session": true, "turn": true,
}

// LinkerConfig configures the save-time graph edge linker.
type LinkerConfig struct {
	Enabled       bool
	UpdatesOnly   bool
	Timeout       time.Duration // default 200ms
	MaxTags       int           // max entities inspected (default 5)
	MaxCandidates int           // max candidate memories evaluated (default 8)
}

func DefaultLinkerConfig() LinkerConfig {
	return LinkerConfig{
		Enabled:       false,
		Timeout:       200 * time.Millisecond,
		MaxTags:       5,
		MaxCandidates: 8,
	}
}

// LinkOnSave evaluates a newly inserted memory against existing memories of the
// same agent and tenant, creating 'associated' or 'updates' edges.
// It is strictly best-effort, bounded by a 200ms deadline, and never returns an error
// that would fail a memory write.
func (e *Engine) LinkOnSave(ctx context.Context, m *domain.Memory, cfg LinkerConfig) {
	if !cfg.Enabled || m == nil {
		return
	}

	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 200 * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	ctx = db.WithRLSScope(ctx, m.TenantID, m.AgentID, m.TeamID)

	if err := linkEntities(ctx, e.rlspool, m, cfg, nil, ""); err != nil {
		slog.Warn("save-time graph linking failed (best-effort)", "memory_id", m.ID, "err", err)
	}
}

type candidateMemory struct {
	domain.Validity
	ID           uuid.UUID
	Content      string
	CreatedAt    time.Time
	DocumentDate time.Time
	EventDate    *time.Time
	EntityTags   []string
	AgentID      string
	ProjectID    *string
}

type linkDB interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
}

// The synchronous path keeps the existing save budget. Upkeep also uses the
// stored vector, once available, without requesting another embedding.
func linkEntities(ctx context.Context, db linkDB, m *domain.Memory, cfg LinkerConfig, collect func(uuid.UUID, uuid.UUID, float32, json.RawMessage), model string) error {
	// In updates-only mode a paragraph can only produce a possible update.
	// possibleUpdateScope requires a shared project or matching dated titles.
	// Without either on this side no candidate can qualify. Full graph mode
	// still needs the lookup for shared entity associations.
	if cfg.UpdatesOnly {
		if !candidateConfirmed(m.FactStatus, "") {
			return nil
		}
		if (m.ProjectID == nil || *m.ProjectID == "") && hasDecisionParagraph(m.Content) && !titleDate.MatchString(m.Content) {
			return nil
		}
	}

	var specificTags []string
	for _, tag := range m.EntityTags {
		t := strings.ToLower(strings.TrimSpace(tag))
		if t == "" || ubiquitousEntityTags[t] {
			continue
		}
		if !slices.Contains(specificTags, t) {
			specificTags = append(specificTags, t)
		}
		if len(specificTags) >= cfg.MaxTags {
			break
		}
	}
	evidence := readDecisionEvidence(m.Content)
	words := ftsWords(m.Content, evidence.known, evidence.replacements...)
	if collect == nil && len(specificTags) == 0 && words == "" {
		return nil
	}

	maxCand := cfg.MaxCandidates
	if maxCand <= 0 {
		maxCand = 8
	}

	// Relevant memories of this agent that share a specific entity tag
	// or content words (so "deploys moved to tuesdays" finds "deploys happen on
	// fridays", which has no entity tags). Only memories this one can be
	// compared with: the same project's and global ones, never another
	// project's (ADR 0044), so one project's decision can't supersede another's.
	// In a team (ADR 0045), a team save is also compared with teammates' shared
	// memories in the same project ($8), so a teammate's newer decision
	// supersedes an older one; never their global or profile memories.
	const whose = `((agent_id = $1 AND tenant_id = $2)
			   OR ($8::uuid IS NOT NULL AND $7::text IS NOT NULL AND team_id = $8 AND project_id = $7 AND memory_type <> 'profile'))`
	sql := `
		SELECT id, content, created_at, document_date, event_date, entity_tags,valid_from,valid_until,COALESCE(fact_status,'') AS fact_status,agent_id,project_id
		FROM memories
		WHERE ` + whose + ` AND id != $3
		  AND ($7::text IS NULL OR project_id IS NULL OR project_id = $7)
		  AND (entity_tags && $4::text[] OR to_tsvector('english', content) @@ to_tsquery('english', NULLIF($6, '')))
		ORDER BY COALESCE(ts_rank(to_tsvector('english', content), to_tsquery('english', NULLIF($6, '')), 32), 0) DESC,
		         (project_id IS NOT DISTINCT FROM $7::text) DESC,
		         COALESCE(entity_tags && $4::text[], false) DESC,
		         created_at DESC, id
		LIMIT $5`
	args := []any{m.AgentID, m.TenantID, m.ID, specificTags, maxCand, words, m.ProjectID, m.TeamID}
	if collect != nil {
		// Keep the immediate ADR 0044/0045 behavior above. Automatic upkeep
		// only considers the same owner, project and sharing boundary.
		sql = neighbourSQL
		subject := ""
		if !hasDecisionParagraph(m.Content) {
			if slots := factSlots(cleanText(m.Content)); len(slots) > 0 {
				subject = slots[0].subj
			}
		}
		args = append(args, subject, model)
	}
	rows, err := db.Query(ctx, sql, args...)
	if err != nil {
		return err
	}
	defer rows.Close()

	var candidates []candidateMemory
	for rows.Next() {
		var c candidateMemory
		if err := rows.Scan(&c.ID, &c.Content, &c.CreatedAt, &c.DocumentDate, &c.EventDate, &c.EntityTags, &c.ValidFrom, &c.ValidUntil, &c.FactStatus, &c.AgentID, &c.ProjectID); err != nil {
			return err
		}
		candidates = append(candidates, c)
	}
	if err := rows.Err(); err != nil {
		return err
	}

	for _, cand := range candidates {
		if err := ctx.Err(); err != nil {
			return err
		}
		// Calculate shared specific entities
		var shared []string
		for _, t := range cand.EntityTags {
			tl := strings.ToLower(strings.TrimSpace(t))
			if slices.Contains(specificTags, tl) && !slices.Contains(shared, tl) {
				shared = append(shared, tl)
			}
		}

		// A newer fact replaces an older one when they contradict, or when it
		// restates it (not for episodes: a repeated event is a second event).
		long := hasDecisionParagraph(m.Content) || hasDecisionParagraph(cand.Content)
		if long && candidateConfirmed(m.FactStatus, cand.FactStatus) {
			linked, err := linkPossibleUpdate(ctx, db, m, cand, evidence)
			if err != nil {
				return err
			}
			if linked {
				continue
			}
		}
		conf, basis := float32(0), "contradiction"
		if !long {
			conf = DetectContradiction(m.Content, cand.Content)
		}
		if !long && conf < 0.7 && m.MemoryType != domain.Episodic && NearDuplicate(m.Content, cand.Content) {
			conf, basis = 0.9, "duplicate"
		}
		if conf >= 0.7 && candidateConfirmed(m.FactStatus, cand.FactStatus) {
			// Updates edge: directed newer -> older
			newerID, olderID := determineTemporalOrder(m, cand)
			if newerID == uuid.Nil {
				continue // No direction can be inferred for simultaneous decisions.
			}
			meta, _ := json.Marshal(map[string]any{
				"basis":           basis,
				"confidence":      conf,
				"shared_entities": shared,
			})
			if collect != nil {
				collect(newerID, olderID, conf, meta)
				continue
			}
			if err := insertEdge(ctx, db, m.TenantID, newerID, olderID, domain.RelUpdates, conf, meta, m.AgentID); err != nil {
				return err
			}
			metrics.GraphEdgesCreated.WithLabelValues("updates").Inc()
		} else if len(shared) > 0 && !cfg.UpdatesOnly {
			// Associated edge: undirected, stored canonically (smaller UUID -> larger UUID)
			srcID, tgtID := m.ID, cand.ID
			if srcID.String() > tgtID.String() {
				srcID, tgtID = tgtID, srcID
			}
			edgeConf := 0.5 + 0.1*float32(len(shared)-1)
			if edgeConf > 0.8 {
				edgeConf = 0.8
			}
			meta, _ := json.Marshal(map[string]any{
				"basis":           "entity",
				"shared_entities": shared,
			})
			if err := insertEdge(ctx, db, m.TenantID, srcID, tgtID, domain.RelAssociated, edgeConf, meta, m.AgentID); err != nil {
				return err
			}
			metrics.GraphEdgesCreated.WithLabelValues("associated").Inc()
		}
	}
	return nil
}

// ftsWords turns content into an OR full-text query of its distinctive words
// ("deploys | moved | tuesdays"), or "" when there are none.
func ftsWords(content string, clauses []decisionClause, replacements ...priorDecision) string {
	var words []string
	add := func(text string) {
		for _, w := range strings.FieldsFunc(strings.ToLower(text), func(r rune) bool {
			return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9')
		}) {
			if len(words) == 8 {
				return
			}
			if len(w) < 3 || len(w) > 64 || stopWords[w] || strings.Trim(w, "0123456789") == "" || slices.Contains(words, w) {
				continue
			}
			words = append(words, w)
		}
	}
	// Reserve terms for the actual subject and value, even when the
	// surrounding note has many alphabetically earlier words.
	for _, r := range replacements {
		add(strings.Join(r.past, " "))
	}
	for _, explicit := range []bool{true, false} {
		for _, r := range replacements {
			if r.explicit == explicit {
				add(strings.Join(r.context, " "))
			}
		}
	}
	for _, clause := range clauses {
		for _, match := range [][]string{clause.dropped, clause.only, clause.change, clause.timeOrPlace} {
			if match != nil {
				add(match[1])
				if len(match) > 2 {
					add(match[2])
				}
			}
		}
		for _, slot := range clause.slots {
			add(slot.subj)
			add(slot.val)
		}
	}
	add(content[:min(len(content), maxDecisionBytes)])
	return strings.Join(words, " | ")
}

func candidateConfirmed(a, b string) bool {
	return (a == "" || a == "confirmed") && (b == "" || b == "confirmed")
}

func linkPossibleUpdate(ctx context.Context, db linkDB, m *domain.Memory, candidate candidateMemory, evidence decisionEvidence) (bool, error) {
	// Both references must be reviewable by the account that owns the
	// candidate. Cross-account review is a separate permission decision.
	if candidate.AgentID != m.AgentID {
		return false, nil
	}
	newer, older := determineTemporalOrder(m, candidate)
	if newer == uuid.Nil {
		return false, nil
	}
	peer := readDecisionEvidence(candidate.Content)
	if !possibleUpdateScope(m.ProjectID, candidate.ProjectID, evidence.scope, peer.scope) {
		return false, nil
	}
	prior, later := peer, evidence
	if newer != m.ID {
		prior, later = evidence, peer
	}
	if !possibleDecisionUpdate(prior, later) {
		return false, nil
	}
	// Use the existing association type so a candidate cannot suppress facts
	// through the updates path. The basis distinguishes it at review time.
	meta, _ := json.Marshal(map[string]string{"basis": possibleUpdateBasis})
	tag, err := db.Exec(ctx, `
		INSERT INTO memory_relations (id, tenant_id, source_memory_id, target_memory_id, relation_type, confidence, metadata, created_by)
		VALUES ($1, $2, $3, $4, 'associated', $5, $6, $7)
		ON CONFLICT (source_memory_id, target_memory_id, relation_type) DO UPDATE
		SET metadata = EXCLUDED.metadata, confidence = EXCLUDED.confidence
		WHERE memory_relations.metadata->>'basis' IS DISTINCT FROM $8`,
		uuid.New(), m.TenantID, newer, older, possibleUpdateConfidence, meta, m.AgentID, possibleUpdateBasis)
	if err == nil && tag.RowsAffected() > 0 {
		metrics.GraphEdgesCreated.WithLabelValues(possibleUpdateBasis).Inc()
	}
	return err == nil, err
}

func insertEdge(ctx context.Context, db linkDB, tenantID uuid.UUID, src, tgt uuid.UUID, rel domain.RelationType, conf float32, meta json.RawMessage, createdBy string) error {
	_, err := db.Exec(ctx, `
		INSERT INTO memory_relations (id, tenant_id, source_memory_id, target_memory_id, relation_type, confidence, metadata, created_by)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		ON CONFLICT (source_memory_id, target_memory_id, relation_type) DO NOTHING`,
		uuid.New(), tenantID, src, tgt, string(rel), conf, meta, createdBy)
	return err
}

func determineTemporalOrder(m *domain.Memory, cand candidateMemory) (newer, older uuid.UUID) {
	timeM := memoryTime(m.EventDate, m.DocumentDate, m.CreatedAt)
	timeCand := memoryTime(cand.EventDate, cand.DocumentDate, cand.CreatedAt)
	if m.ValidFrom != nil {
		timeM = *m.ValidFrom
	}
	if cand.ValidFrom != nil {
		timeCand = *cand.ValidFrom
	}
	if timeM.After(timeCand) {
		return m.ID, cand.ID
	}
	if timeCand.After(timeM) {
		return cand.ID, m.ID
	}
	return uuid.Nil, uuid.Nil
}

func memoryTime(eventDate *time.Time, docDate, createdAt time.Time) time.Time {
	if eventDate != nil && !eventDate.IsZero() {
		return *eventDate
	}
	if !docDate.IsZero() {
		return docDate
	}
	return createdAt
}
