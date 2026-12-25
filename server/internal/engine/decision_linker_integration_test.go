// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/testdb"
)

func TestDecisionLinkerFindsOlderProjectDecision(t *testing.T) {
	pool := testdb.Pool(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	eng := New(pool, nil, nil)
	tenant, agent := uuid.New(), "decision-"+uuid.NewString()
	if _, err := pool.Exec(ctx, "INSERT INTO tenants (id, name) VALUES ($1, 'decision linker test')", tenant); err != nil {
		t.Fatal(err)
	}
	defer pool.Exec(context.Background(), "DELETE FROM tenants WHERE id = $1", tenant)
	if _, err := pool.Exec(ctx, "INSERT INTO agent_identities (id, tenant_id) VALUES ($1,$2)", agent, tenant); err != nil {
		t.Fatal(err)
	}
	nov28 := time.Date(2026, 11, 28, 9, 0, 0, 0, time.UTC)
	dec15 := nov28.AddDate(0, 0, 17)
	project := "lookstay"
	insert := func(content string, project *string, saved, decided time.Time) *domain.Memory {
		t.Helper()
		m := &domain.Memory{ID: uuid.New(), AgentID: agent, TenantID: tenant, ProjectID: project,
			Content: content, CreatedAt: saved, DocumentDate: saved, EventDate: &decided, MemoryType: domain.Semantic}
		_, err := pool.Exec(ctx, `INSERT INTO memories (id, agent_id, tenant_id, project_id, content,
			memory_type, visibility, created_at, document_date, event_date, entity_tags, confidence, last_accessed_at)
			VALUES ($1,$2,$3,$4,$5,'semantic','private',$6,$6,$7,'{}',1.0,$6)`,
			m.ID, agent, tenant, project, content, saved, decided)
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	campaign := realisticDecisionCases[0]
	older := insert(campaign.old, nil, dec15.Add(time.Hour), nov28)
	// No candidate has entity tags. More recent rows match the broad project
	// term and would exhaust a recency-only shortlist.
	for i := range 12 {
		insert("LookStay added a new report for the reservations team.", &project, dec15.Add(time.Duration(i+2)*time.Hour), dec15)
	}
	other := "different-project"
	insert(campaign.old, &other, dec15.Add(24*time.Hour), nov28)
	insert(decisionCases[4].next, &project, dec15.Add(3*time.Hour), dec15)
	newer := insert(campaign.next, &project, dec15, dec15)
	// Deliberately invert save order and decision dates. Use a wider DB
	// timeout in the fixture so database startup load cannot hide ordering bugs.
	cfg := DefaultLinkerConfig()
	cfg.Enabled, cfg.UpdatesOnly = true, true
	cfg.Timeout = 2 * time.Second
	eng.LinkOnSave(ctx, newer, cfg)

	chain, err := eng.MemoryChain(ctx, agent, tenant, newer.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(chain.RelatedMemories) != 1 || chain.RelatedMemories[0].MemoryID != older.ID.String() ||
		chain.RelatedMemories[0].RelationType == nil || *chain.RelatedMemories[0].RelationType != possibleUpdateBasis {
		t.Fatalf("expected one older campaign update, got %+v", chain.RelatedMemories)
	}
	stats, err := eng.AnalyzeConflicts(ctx, agent, tenant)
	if err != nil || stats.TotalConflicts != 1 || stats.UnresolvedConflicts != 1 ||
		stats.PossibleUpdateCount != 1 || len(stats.PossibleUpdates) != 1 ||
		stats.PossibleUpdates[0].NewerMemoryID != newer.ID || stats.PossibleUpdates[0].OlderMemoryID != older.ID {
		t.Fatalf("expected one review candidate, got %+v (err %v)", stats, err)
	}
	edges, err := eng.relationsTouching(ctx, []uuid.UUID{newer.ID, older.ID})
	if err != nil || len(edges) != 1 || edges[0].Type != domain.RelAssociated {
		t.Fatalf("review must only create an association, got %+v (err %v)", edges, err)
	}
	results := []domain.SearchResult{
		{MemoryID: older.ID.String(), Content: older.Content, CreatedAt: older.CreatedAt.Format(time.RFC3339)},
		{MemoryID: newer.ID.String(), Content: newer.Content, CreatedAt: newer.CreatedAt.Format(time.RFC3339)},
	}
	resolveSearchContradictions(results, edges)
	if results[0].IsSuperseded || results[1].IsSuperseded {
		t.Fatal("a possible update must leave both memories visible")
	}
	var source, target uuid.UUID
	err = pool.QueryRow(ctx, `SELECT source_memory_id, target_memory_id FROM memory_relations
		WHERE tenant_id = $1 AND relation_type = 'associated' AND metadata->>'basis' = 'possible_update'`, tenant).Scan(&source, &target)
	if err != nil || source != newer.ID || target != older.ID {
		t.Fatalf("edge should follow decision dates: %s to %s (err %v)", source, target, err)
	}
}

func TestDecisionLinkerPrefersValidFromAndAbstainsOnEqualDates(t *testing.T) {
	first := time.Date(2026, 11, 28, 0, 0, 0, 0, time.UTC)
	later := first.AddDate(0, 0, 17)
	m := &domain.Memory{ID: uuid.New(), DocumentDate: first, EventDate: &later}
	candidate := candidateMemory{ID: uuid.New(), CreatedAt: later, DocumentDate: later, EventDate: &first}
	if newer, older := determineTemporalOrder(m, candidate); newer != m.ID || older != candidate.ID {
		t.Fatal("expected event dates to take precedence over document dates")
	}
	m.ValidFrom = &first
	if newer, older := determineTemporalOrder(m, candidate); newer != uuid.Nil || older != uuid.Nil {
		t.Fatal("equal effective dates do not determine an update direction")
	}
}

func TestDecisionLinkerQueryKeepsDecisionTerms(t *testing.T) {
	content := realisticDecisionCases[0].next
	evidence := readDecisionEvidence(content)
	query := ftsWords(content, evidence.known, evidence.replacements...)
	for _, word := range []string{"lookstay", "ads", "bengaluru"} {
		if !strings.Contains(query, word) {
			t.Errorf("missing %q from %q", word, query)
		}
	}
	if words := strings.Split(query, " | "); len(words) > 8 {
		t.Fatalf("query term budget exceeded: %v", words)
	}
}
