// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/extract"
)

// Raw fields distinguish omission (preserve or infer) from null (clear).
type memoryDates struct {
	DocumentDate json.RawMessage `json:"document_date"`
	EventDate    json.RawMessage `json:"event_date"`
	ValidFrom    json.RawMessage `json:"valid_from"`
	ValidUntil   json.RawMessage `json:"valid_until"`
	FactStatus   *string         `json:"fact_status"`
}

func parseInstant(raw json.RawMessage) (*time.Time, error) {
	if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return nil, nil
	}
	var t time.Time
	if err := json.Unmarshal(raw, &t); err != nil || t.IsZero() {
		return nil, fmt.Errorf("expected an RFC3339 timestamp")
	}
	t = t.UTC().Truncate(time.Microsecond)
	return &t, nil
}

func (d memoryDates) apply(m *domain.Memory, old *domain.Memory) error {
	if old != nil {
		m.DocumentDate = old.DocumentDate
		m.EventDate = old.EventDate
		m.Validity = old.Validity
	}
	if d.DocumentDate != nil {
		t, err := parseInstant(d.DocumentDate)
		if err != nil || t == nil {
			return fmt.Errorf("document_date must be an RFC3339 timestamp")
		}
		m.DocumentDate = *t
	}
	if d.EventDate == nil && old == nil {
		anchor := m.DocumentDate
		if d.DocumentDate == nil {
			// A live "yesterday" conveys a day, not the clock time of the
			// write. Keep retries stable. Imports keep their supplied anchor.
			anchor = anchor.UTC().Truncate(24 * time.Hour)
		}
		m.EventDate = extract.EventDate(m.Content, anchor)
	}
	for _, f := range []struct {
		name string
		raw  json.RawMessage
		dest **time.Time
	}{
		{"event_date", d.EventDate, &m.EventDate}, {"valid_from", d.ValidFrom, &m.ValidFrom}, {"valid_until", d.ValidUntil, &m.ValidUntil},
	} {
		if f.raw == nil {
			continue
		}
		t, err := parseInstant(f.raw)
		if err != nil {
			return fmt.Errorf("invalid %s format: %w", f.name, err)
		}
		*f.dest = t
	}
	if d.FactStatus != nil {
		switch *d.FactStatus {
		case "confirmed", "planned", "cancelled":
			m.FactStatus = *d.FactStatus
		default:
			return fmt.Errorf("fact_status must be confirmed, planned or cancelled")
		}
	}
	if m.ValidFrom != nil && m.ValidUntil != nil && !m.ValidFrom.Before(*m.ValidUntil) {
		return fmt.Errorf("valid_until must be later than valid_from")
	}
	return nil
}

// valid_at is an effective-time filter. as_of on the memory listing instead
// reconstructs what was recorded at an instant.
func readValidity(r *http.Request, q *domain.SearchQuery, now time.Time) error {
	v := r.URL.Query()
	q.FactStatus = v.Get("fact_status")
	switch q.FactStatus {
	case "", "confirmed", "planned", "cancelled":
	default:
		return fmt.Errorf("unknown fact_status")
	}
	if !v.Has("valid_at") {
		return nil
	}
	switch t := v.Get("valid_at"); t {
	case "all":
		q.AllTimes = true
	case "now":
		q.ValidAt = &now
	default:
		at, err := time.Parse(time.RFC3339Nano, t)
		if err != nil {
			return fmt.Errorf("valid_at must be now, all or an RFC3339 timestamp")
		}
		q.ValidAt = &at
	}
	if q.ValidAt != nil && (q.FactStatus == "planned" || q.FactStatus == "cancelled") {
		return fmt.Errorf("only confirmed facts can be effective")
	}
	return nil
}
