// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/memrohq/memro/server/internal/domain"
)

func TestMemoryDateInputs(t *testing.T) {
	var in createMemoryRequest
	if err := json.Unmarshal([]byte(`{"content":"Arrived yesterday","document_date":"2023-12-01T10:00:00+05:30","fact_status":"planned"}`), &in); err != nil {
		t.Fatal(err)
	}
	m := domain.Memory{Content: in.Content, DocumentDate: time.Now()}
	if err := in.memoryDates.apply(&m, nil); err != nil {
		t.Fatal(err)
	}
	if m.EventDate == nil || m.EventDate.Format(time.RFC3339) != "2023-11-30T04:30:00Z" || m.FactStatus != "planned" {
		t.Fatalf("late import: %+v", m)
	}
	var edit memoryDates
	if err := json.Unmarshal([]byte(`{"event_date":null,"fact_status":"confirmed"}`), &edit); err != nil {
		t.Fatal(err)
	}
	updated := domain.Memory{Content: "Fixed"}
	if err := edit.apply(&updated, &m); err != nil {
		t.Fatal(err)
	}
	if updated.EventDate != nil || updated.FactStatus != "confirmed" || !updated.DocumentDate.Equal(m.DocumentDate) {
		t.Fatalf("edit: %+v", updated)
	}
}
