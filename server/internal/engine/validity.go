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
	edges, err := e.relationsTouching(ctx, ids)
	if err != nil {
		return nil, false, err
	}
	var sources []uuid.UUID
	for _, r := range edges {
		if r.Type == domain.RelUpdates {
			sources = append(sources, r.From)
		}
	}
	if len(sources) == 0 {
		return nil, false, nil
	}
	q.ValidAt = &at
	allowed, err := e.searchableIDs(ctx, q, tenant, sources)
	if err != nil {
		return nil, false, err
	}
	var active []domain.Relation
	for _, r := range edges {
		if r.Type == domain.RelUpdates && allowed[r.From] {
			active = append(active, r)
		}
	}
	return active, true, nil
}
