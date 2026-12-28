// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
)

func TestMemoryProvenance(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	conversation := uuid.NewString()
	code, b := e.do(&a, "v2", "POST", "/memory", j(map[string]any{"content": "The index uses cosine distance", "session_id": conversation, "metadata": map[string]string{"agent_session": "codex:abc12345"}}), nil)
	e.must(200, code, b, "remember")
	code, b = e.do(&a, "v2", "GET", "/search?mode=keyword&query=cosine&context_mode=session", nil, nil)
	e.must(200, code, b, "recall")
	var got domain.SearchResponse
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.Results) != 1 || got.Results[0].SavedBy != "codex:abc12345" || got.Results[0].SessionID == nil || *got.Results[0].SessionID != conversation || len(got.Contexts) != 1 || got.Contexts[0].Items[0].SavedBy != "codex:abc12345" {
		t.Fatalf("missing origin: %s", b)
	}
}
