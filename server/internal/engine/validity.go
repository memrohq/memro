// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
)

// A day in prose means the state at the close of that UTC day. PostgreSQL
// stores microseconds. Explicit API timestamps always win.
var pastDate = regexp.MustCompile(`(?i)\b(?:what was true on|as of)\s+(\d{4}-\d{2}-\d{2})\b`)
var priorChoice = regexp.MustCompile(`(?i)\bwhat did (?:we|i|you) use before(?:\s+(?:for|in|on)\b|\s*[?.!]*$)`)

func asksPriorChoice(q domain.SearchQuery) bool {
	return !q.AllTimes && q.ValidAt == nil && q.FactStatus == "" && (q.Order == "" || q.Order == "score") && priorChoice.MatchString(q.Query)
}

// Keep discovery broad. Apply the implicit present only to an unambiguous
// current-state request, never to a substring such as "now" in "know".
func atSearchTime(q domain.SearchQuery, now time.Time) domain.SearchQuery {
	if q.ValidAt != nil || q.AllTimes || q.FactStatus != "" {
		return q
	}
	if match := pastDate.FindStringSubmatch(q.Query); match != nil {
		if day, err := time.Parse(time.DateOnly, match[1]); err == nil {
			end := day.Add(24*time.Hour - time.Microsecond)
			q.ValidAt = &end
		}
		return q
	}
	if DetectQueryIntent(q.Query) != "current" {
		return q
	}
	for _, w := range strings.FieldsFunc(strings.ToLower(q.Query), func(r rune) bool { return !unicode.IsLetter(r) }) {
		switch w {
		case "current", "currently", "now":
			q.ValidAt = &now
			return q
		}
	}
	return q
}

// Filter before keyword/document frequencies, vector limits and graph walks.
// A late import may describe a much earlier state. Recorded-time history
// remains a different operation (ListMemoriesAsOf).
func validityFilter(at *time.Time, status string, args *[]any) string {
	var clause string
	if status != "" {
		*args = append(*args, status)
		clause = fmt.Sprintf(" AND m.fact_status=$%d", len(*args))
	}
	if at != nil {
		*args = append(*args, *at)
		clause += fmt.Sprintf(` AND (m.fact_status IS NULL OR m.fact_status='confirmed')
            AND COALESCE(m.valid_from,m.event_date,m.document_date,m.created_at) <= $%[1]d
            AND (m.valid_until IS NULL OR m.valid_until > $%[1]d)`, len(*args))
	}
	return clause
}

func effectiveTime(r domain.SearchResult) time.Time {
	if r.ValidFrom != nil {
		return *r.ValidFrom
	}
	return resultTime(r)
}

// Only an effective assertion can displace another fact. Keep plans and
// expired records in discovery with a label, including in session context.
func resolveAt(at time.Time, results []domain.SearchResult, relations []domain.Relation, flags ...bool) bool {
	var active []domain.SearchResult
	var positions []int
	dynamic := false
	for i := range results {
		r := &results[i]
		r.InactiveReason = r.Validity.InactiveReason(at, resultTime(*r))
		if r.ValidUntil != nil || r.InactiveReason == "upcoming" {
			dynamic = true
		}
		if r.InactiveReason == "" {
			active = append(active, *r)
			positions = append(positions, i)
		}
	}
	resolveSearchContradictions(active, relations, flags...)
	for i, pos := range positions {
		results[pos] = active[i]
	}
	return dynamic
}

// An update can point outside the shortlist. Verify the source against the
// same permission, project and time constraints before exposing its ID.
func (e *Engine) activeUpdates(ctx context.Context, q domain.SearchQuery, tenant uuid.UUID, ids []uuid.UUID, at time.Time) ([]domain.Relation, bool, error) {
	// Only incoming updates can supersede a shortlisted ID. Keep an
	// inactive source as a cache veto: a future fact may take effect without a write.
	q.ValidAt = &at
	args := []any{q.AgentID, tenant, ids}
	sql := `SELECT r.source_memory_id,r.target_memory_id,m.id IS NOT NULL
 FROM memory_relations r LEFT JOIN memories m ON m.id=r.source_memory_id AND ` + ownerClause(q, &args) + searchableFilter + queryFilter(q, &args) + `
 WHERE r.relation_type='updates' AND r.target_memory_id=ANY($3)`
	rows, err := e.rlspool.Query(ctx, sql, args...)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	var active []domain.Relation
	found := false
	for rows.Next() {
		var r domain.Relation
		var allowed bool
		if err := rows.Scan(&r.From, &r.To, &allowed); err != nil {
			return nil, false, err
		}
		found = true
		if allowed {
			r.Type = domain.RelUpdates
			active = append(active, r)
		}
	}
	return active, found, rows.Err()
}

// candidateUpdatesFilter runs before the retrieval limit, so a superseded
// top hit cannot crowd out its replacement. Reuse the same permissions and
// validity checks for the source. Discovery and history keep their labels.
func candidateUpdatesFilter(q domain.SearchQuery, args *[]any, semantic bool) string {
	if !q.ResolveContradictions || q.ValidAt == nil || q.AllTimes || q.FactStatus != "" || DetectQueryIntent(q.Query) != "current" {
		return ""
	}
	source := ownerClause(q, args) + searchableFilter + queryFilter(q, args)
	if semantic {
		// Match semanticIDs' dimension and model parameters. A pending embedding cannot replace a vector hit.
		source += ` AND EXISTS (SELECT 1 FROM memory_embeddings rv WHERE rv.memory_id=m.id AND rv.dims=$4 AND rv.model=$6)`
	}
	return ` AND NOT EXISTS (
 SELECT 1 FROM memory_relations rel
 JOIN (SELECT m.id, COALESCE(m.valid_from,m.event_date,m.document_date,m.created_at) AS effective
       FROM memories m WHERE ` + source + `) replacement ON replacement.id=rel.source_memory_id
 WHERE rel.target_memory_id=m.id AND rel.relation_type='updates'
 AND replacement.id<>m.id
 AND replacement.effective >= COALESCE(m.valid_from,m.event_date,m.document_date,m.created_at))`
}
