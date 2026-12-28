// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/auth"
	"github.com/memrohq/memro/server/internal/domain"
)

func TestBatchMemoryIngest(t *testing.T) {
	e := setup(t)

	t.Run("Success_PreservesAttributesAndInputOrder", func(t *testing.T) {
		a := newAgent(t)
		e.register(a)

		now := time.Now().UTC().Truncate(time.Second)
		evDate1 := now.Add(-2 * time.Hour).Format(time.RFC3339)
		evDate2 := now.Add(-1 * time.Hour).Format(time.RFC3339)
		session1 := uuid.New().String()
		session2 := uuid.New().String()

		batch := []map[string]any{
			{
				"content":     "First memory: user prefers dark mode",
				"memory_type": "profile",
				"event_date":  evDate1,
				"session_id":  session1,
				"metadata":    map[string]any{"source": "test", "priority": 1},
			},
			{
				"content":     "Second memory: user visited Kyoto in spring",
				"memory_type": "episodic",
				"event_date":  evDate2,
				"session_id":  session1,
				"metadata":    map[string]any{"source": "test", "city": "Kyoto"},
			},
			{
				"content":     "Third memory: Go routines communicate via channels",
				"memory_type": "semantic",
				"session_id":  session2,
				"metadata":    map[string]any{"lang": "go"},
			},
		}

		code, b := e.do(&a, "v2", "POST", "/memories/batch", j(batch), nil)
		e.must(200, code, b, "batch ingest")

		var resp struct {
			IDs      []string `json:"ids"`
			Count    int      `json:"count"`
			Memories []struct {
				ID         string          `json:"id"`
				Content    string          `json:"content"`
				MemoryType string          `json:"memory_type"`
				EventDate  *string         `json:"event_date"`
				SessionID  *string         `json:"session_id"`
				Metadata   json.RawMessage `json:"metadata"`
			} `json:"memories"`
		}
		if err := json.Unmarshal(b, &resp); err != nil {
			t.Fatalf("unmarshal response: %v", err)
		}

		if resp.Count != 3 || len(resp.IDs) != 3 || len(resp.Memories) != 3 {
			t.Fatalf("expected 3 memories, got count=%d ids=%d memories=%d", resp.Count, len(resp.IDs), len(resp.Memories))
		}

		// Verify order matches input
		for i, id := range resp.IDs {
			if id != resp.Memories[i].ID {
				t.Fatalf("ID order mismatch at index %d: ids[%d]=%s, memories[%d].id=%s", i, i, id, i, resp.Memories[i].ID)
			}
		}

		if resp.Memories[0].Content != "First memory: user prefers dark mode" || resp.Memories[0].MemoryType != "profile" {
			t.Fatalf("item 0 unexpected: %+v", resp.Memories[0])
		}
		if resp.Memories[0].SessionID == nil || *resp.Memories[0].SessionID != session1 {
			t.Fatalf("item 0 session_id mismatch: expected %s, got %v", session1, resp.Memories[0].SessionID)
		}

		// Verify DB count
		count, err := e.st.CountMemories(t.Context(), a.id, domain.DefaultTenantID)
		if err != nil {
			t.Fatalf("CountMemories: %v", err)
		}
		if count != 3 {
			t.Fatalf("expected DB count 3, got %d", count)
		}
	})

	t.Run("PayloadFormats", func(t *testing.T) {
		a := newAgent(t)
		e.register(a)

		// Object with "memories" key
		obj1 := map[string]any{
			"memories": []map[string]any{
				{"content": "Format test 1"},
				{"content": "Format test 2"},
			},
		}
		code, b := e.do(&a, "v2", "POST", "/memories/batch", j(obj1), nil)
		e.must(200, code, b, "object with memories key")

		// Object with "items" key
		obj2 := map[string]any{
			"items": []map[string]any{
				{"content": "Format test 3"},
			},
		}
		code, b = e.do(&a, "v2", "POST", "/memories/batch", j(obj2), nil)
		e.must(200, code, b, "object with items key")
	})

	t.Run("AtomicRollbackOnInvalidItem", func(t *testing.T) {
		a := newAgent(t)
		e.register(a)

		batch := []map[string]any{
			{"content": "Valid item 1"},
			{"content": "Valid item 2"},
			{"content": ""}, // Invalid: empty content
			{"content": "Valid item 3"},
		}

		code, b := e.do(&a, "v2", "POST", "/memories/batch", j(batch), nil)
		e.must(400, code, b, "empty content should fail batch")

		// Ensure nothing was committed to DB
		count, err := e.st.CountMemories(t.Context(), a.id, domain.DefaultTenantID)
		if err != nil {
			t.Fatalf("CountMemories: %v", err)
		}
		if count != 0 {
			t.Fatalf("expected 0 memories in DB due to atomic rollback, got %d", count)
		}
	})

	t.Run("InvalidMemoryTypeAndDateFormat", func(t *testing.T) {
		a := newAgent(t)
		e.register(a)

		// Invalid memory_type
		badTypeBatch := []map[string]any{
			{"content": "Good content", "memory_type": "nonexistent_type"},
		}
		code, b := e.do(&a, "v2", "POST", "/memories/batch", j(badTypeBatch), nil)
		e.must(400, code, b, "invalid memory_type should fail")

		// Invalid event_date
		badDateBatch := []map[string]any{
			{"content": "Good content", "event_date": "not-a-date"},
		}
		code, b = e.do(&a, "v2", "POST", "/memories/batch", j(badDateBatch), nil)
		e.must(400, code, b, "invalid event_date should fail")
	})

	t.Run("SizeLimits", func(t *testing.T) {
		a := newAgent(t)
		e.register(a)

		// Empty batch
		code, b := e.do(&a, "v2", "POST", "/memories/batch", j([]map[string]any{}), nil)
		e.must(400, code, b, "empty batch should fail")

		// Exceed 500 limit
		tooMany := make([]map[string]any, 501)
		for i := range tooMany {
			tooMany[i] = map[string]any{"content": fmt.Sprintf("Item %d", i)}
		}
		code, b = e.do(&a, "v2", "POST", "/memories/batch", j(tooMany), nil)
		e.must(400, code, b, "batch over 500 should fail")
	})

	t.Run("AgentIDMismatch", func(t *testing.T) {
		a := newAgent(t)
		e.register(a)
		otherAgent := newAgent(t)

		batch := []map[string]any{
			{"content": "Valid item"},
			{"content": "Hacker item", "agent_id": otherAgent.id},
		}
		code, b := e.do(&a, "v2", "POST", "/memories/batch", j(batch), nil)
		e.must(403, code, b, "mismatched agent_id should return 403 Forbidden")
	})

	t.Run("APIKeyAuth", func(t *testing.T) {
		a := newAgent(t)
		e.register(a)

		ident, err := e.st.GetIdentity(t.Context(), a.id)
		if err != nil {
			t.Fatalf("GetIdentity: %v", err)
		}

		rawKey, prefix, hash, err := auth.NewAPIKey()
		if err != nil {
			t.Fatalf("NewAPIKey: %v", err)
		}
		err = e.st.CreateAPIKey(t.Context(), uuid.New(), ident.TenantID, a.id, "Test Key", prefix, hash)
		if err != nil {
			t.Fatalf("CreateAPIKey: %v", err)
		}

		batch := []map[string]any{
			{"content": "Memory ingested with API key 1"},
			{"content": "Memory ingested with API key 2"},
		}

		code, b := e.do(nil, "", "POST", "/memories/batch", j(batch), bearer(rawKey))
		e.must(200, code, b, "batch with API key")

		var resp struct {
			Count int `json:"count"`
		}
		_ = json.Unmarshal(b, &resp)
		if resp.Count != 2 {
			t.Fatalf("expected count 2, got %d", resp.Count)
		}
	})
}

func TestBatchMemoryCopyAtomicity(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	now := time.Now().UTC().Truncate(time.Second)
	m := &domain.Memory{ID: uuid.New(), AgentID: a.id, TenantID: uuid.Nil, Content: "batch test",
		MemoryType: "semantic", Visibility: "private", CreatedAt: now, LastAccessedAt: now, DocumentDate: now,
		Metadata: json.RawMessage(`{"test": true}`), Topics: []string{"test"}, Source: "import", AuthorType: "user"}
	m.ValidFrom, m.FactStatus = &now, "confirmed"
	ctx := t.Context()
	if err := e.st.InsertMemories(ctx, []*domain.Memory{m, m}); err == nil {
		t.Fatal("duplicate ID should fail the whole batch")
	}
	if n, err := e.st.CountMemories(ctx, a.id, domain.DefaultTenantID); err != nil || n != 0 {
		t.Fatalf("partial batch persisted: count=%d err=%v", n, err)
	}
	second := *m
	second.ID = uuid.New()
	if err := e.st.InsertMemories(ctx, []*domain.Memory{m, &second}); err != nil {
		t.Fatal(err)
	}
	got, err := e.st.GetMemory(ctx, m.ID, a.id, m.TenantID)
	if err != nil || got == nil {
		t.Fatalf("read back batch: %v", err)
	}
	if got.ValidFrom == nil || !got.ValidFrom.Equal(now) || got.FactStatus != m.FactStatus ||
		got.Source != m.Source || got.AuthorType != m.AuthorType || len(got.Topics) != 1 ||
		got.Topics[0] != "test" || string(got.Metadata) != string(m.Metadata) {
		t.Fatalf("batch fields did not round-trip: %+v", got)
	}
}

// #125: batch saves get the same save-time links as single saves (ADR 0023).
func TestBatchSaveCreatesUpdateEdges(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	code, b := e.do(&a, "v2", "POST", "/memory", j(map[string]any{
		"content": "I lived in that apartment for 6 months", "memory_type": "episodic", "event_date": "2023-01-10T10:00:00Z",
	}), nil)
	e.must(200, code, b, "remember older statement")
	var old struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(b, &old)
	code, b = e.do(&a, "v2", "POST", "/memories/batch", j([]map[string]any{{
		"content": "I lived in that apartment for 2 years", "memory_type": "episodic", "event_date": "2023-08-20T14:00:00Z",
	}}), nil)
	e.must(200, code, b, "batch with the newer statement")
	var resp struct {
		IDs []string `json:"ids"`
	}
	_ = json.Unmarshal(b, &resp)
	if len(resp.IDs) != 1 {
		t.Fatalf("batch ids = %v", resp.IDs)
	}
	var edges int
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT count(*) FROM memory_relations
		WHERE source_memory_id = $1 AND target_memory_id = $2 AND relation_type = 'updates'`, resp.IDs[0], old.ID).Scan(&edges); err != nil {
		t.Fatal(err)
	}
	if edges != 1 {
		t.Fatalf("batch save made %d update edges to the older memory, want 1", edges)
	}
}

func TestOfflineRetryAfterLostResponse(t *testing.T) {
	e := setup(t)
	a, b := newAgent(t), newAgent(t)
	e.register(a)
	e.register(b)
	first, second := uuid.NewString(), uuid.NewString()
	var receipts []domain.Memory
	send := func(other bool, ids ...string) []uuid.UUID {
		t.Helper()
		var batch []map[string]any
		for _, id := range ids {
			batch = append(batch, map[string]any{"content": "same text", "metadata": map[string]any{"source": "offline", "offline_id": id}})
		}
		agent := &a
		if other {
			agent = &b
		}
		code, data := e.do(agent, "v2", "POST", "/memories/batch", j(batch), nil)
		e.must(200, code, data, "offline import")
		var result struct {
			Memories []domain.Memory `json:"memories"`
			IDs      []uuid.UUID     `json:"ids"`
		}
		if err := json.Unmarshal(data, &result); err != nil || len(result.IDs) != len(ids) {
			t.Fatalf("invalid receipt %s", data)
		}
		receipts = result.Memories
		return result.IDs
	}
	saved := send(false, first)[0]
	retry := send(false, second, first)
	if len(receipts) != 2 || receipts[1].Content != "same text" || receipts[1].AgentID != a.id || receipts[1].CreatedAt.IsZero() {
		t.Errorf("incomplete live receipt: %+v", receipts)
	}
	if retry[1] != saved || retry[0] == saved {
		t.Fatalf("lost response duplicated a memory or collapsed two saves: %v %v", saved, retry)
	}
	if send(true, first)[0] == saved {
		t.Fatal("different accounts shared an import ID")
	}
	ident, err := e.st.GetIdentity(t.Context(), a.id)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.st.ArchiveMemory(t.Context(), saved, a.id, ident.TenantID, "test", "removed"); err != nil {
		t.Fatal(err)
	}
	if send(false, first)[0] != saved || len(receipts) != 1 || receipts[0].Content != "" {
		t.Fatal("missing archived receipt")
	}
	if count, err := e.st.CountMemories(t.Context(), a.id, domain.DefaultTenantID); err != nil || count != 1 {
		t.Fatalf("archived memory was recreated: %d %v", count, err)
	}
	// Simulate a second uploader winning after the preflight receipt check.
	prior, err := e.st.GetMemory(t.Context(), retry[0], a.id, ident.TenantID)
	if err != nil || prior == nil {
		t.Fatalf("missing original import: %v", err)
	}
	next := *prior
	next.ID = uuid.New()
	prior.CreatedAt = prior.CreatedAt.Add(time.Hour)
	inserted, err := e.st.InsertImportedMemories(t.Context(), []*domain.Memory{prior, &next})
	if !prior.CreatedAt.Equal(next.CreatedAt) {
		t.Errorf("lost race returned a candidate timestamp")
	}
	if err != nil || len(inserted) != 1 || inserted[0].ID != next.ID {
		t.Fatalf("concurrent import: %v %v", inserted, err)
	}
}
