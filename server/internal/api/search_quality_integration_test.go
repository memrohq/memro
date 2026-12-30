// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"context"
	"encoding/json"
	"net/url"
	"strings"
	"testing"

	"github.com/google/uuid"
)

// Keyword search matches memories sharing some of a question's words, and
// max_per_session spreads results across conversations when asked.
func TestSearchFindsPartialMatchesAndSpreadsAcrossSessions(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	ctx := context.Background()
	search := func(q, extra string) []string {
		t.Helper()
		code, body := e.do(&a, "v2", "GET", "/search?query="+url.QueryEscape(q)+"&limit=3&mode=keyword"+extra, nil, nil)
		e.must(200, code, body, "search "+q)
		var r struct {
			Results []struct {
				Content string `json:"content"`
			} `json:"results"`
		}
		_ = json.Unmarshal(body, &r)
		var out []string
		for _, x := range r.Results {
			out = append(out, x.Content)
		}
		return out
	}

	e.remember(a, "The asylum decision arrived after fourteen months.", "episodic")
	if got := search("How long did I wait for the decision on my asylum application?", ""); len(got) != 1 {
		t.Fatalf("a question sharing some words must find the memory: %v", got)
	}
	if got := search(`it's "C++" & (a|b) : !x`, ""); got == nil {
		t.Log("punctuation-only query matched nothing (fine); the point is it did not error")
	}

	// Three memories of one conversation and one of another, all matching.
	s1, s2 := uuid.New(), uuid.New()
	for i, sid := range []uuid.UUID{s1, s1, s1, s2} {
		body := j(map[string]any{"content": []string{"deploy notes alpha", "deploy notes beta", "deploy notes gamma", "deploy notes delta"}[i],
			"memory_type": "episodic", "session_id": sid.String()})
		code, b := e.do(&a, "v2", "POST", "/memory", body, nil)
		e.must(200, code, b, "remember in session")
	}
	_ = ctx
	got := search("deploy notes", "&max_per_session=1")
	seenOther := false
	for _, c := range got[:2] {
		seenOther = seenOther || c == "deploy notes delta"
	}
	if !seenOther {
		t.Fatalf("with max_per_session=1 the second conversation must appear in the top 2: %v", got)
	}
	if got := search("deploy notes", "&max_per_session=0"); len(got) != 3 {
		t.Fatalf("explicit max_per_session=0 should disable the cap: %v", got)
	}
}

func TestSearchDefaultsToTwoResultsPerSessionAndCanOverride(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	s1, s2 := uuid.New(), uuid.New()
	for _, memory := range []struct {
		text string
		sid  uuid.UUID
	}{
		{"deploy guide alpha", s1}, {"deploy guide beta", s1}, {"deploy guide gamma", s1},
		{"deploy guide delta", s2}, {"deploy guide epsilon", uuid.New()},
	} {
		body := j(map[string]any{"content": memory.text, "memory_type": "episodic", "session_id": memory.sid.String()})
		code, b := e.do(&a, "v2", "POST", "/memory", body, nil)
		e.must(200, code, b, "remember in session")
	}
	search := func(extra string) []string {
		t.Helper()
		code, body := e.do(&a, "v2", "GET", "/search?query="+url.QueryEscape("deploy guide")+"&limit=5&mode=keyword"+extra, nil, nil)
		e.must(200, code, body, "search deploy guide")
		var r struct {
			Results []struct {
				SessionID *string `json:"session_id"`
			} `json:"results"`
		}
		if err := json.Unmarshal(body, &r); err != nil {
			t.Fatal(err)
		}
		var ids []string
		for _, item := range r.Results {
			if item.SessionID != nil {
				ids = append(ids, *item.SessionID)
			}
		}
		return ids
	}
	for _, tc := range []struct {
		query string
		cap   int
	}{{"", 2}, {"&max_per_session=1", 1}, {"&max_per_session=0", 5}} {
		ids := search(tc.query)
		counts := map[string]int{}
		for _, id := range ids {
			counts[id]++
		}
		for id, n := range counts {
			if n > tc.cap {
				t.Errorf("query %q returned %d results from session %s (cap %d): %v", tc.query, n, id, tc.cap, ids)
			}
		}
	}
}

func TestSearchSessionContextIncludesNeighborsChronologicallyAndNewestFirst(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	oldSession, newSession := uuid.New(), uuid.New()
	memories := []struct {
		content string
		sid     uuid.UUID
		date    string
	}{
		{"Before the production deploy, we used the Cedar cluster.", oldSession, "2023-07-03T00:00:00Z"},
		{"The production deploy switched the service to Orion on July 4.", oldSession, "2023-07-04T00:00:00Z"},
		{"After the production deploy, we notified support.", oldSession, "2023-07-05T00:00:00Z"},
		{"The production deploy switched the service to Orion again in 2025.", newSession, "2025-07-04T00:00:00Z"},
	}
	for _, memory := range memories {
		body := j(map[string]any{"content": memory.content, "memory_type": "episodic",
			"session_id": memory.sid.String(), "event_date": memory.date})
		code, response := e.do(&a, "v2", "POST", "/memory", body, nil)
		e.must(200, code, response, "remember session context item")
	}
	query := url.QueryEscape("production deploy service Orion")
	code, body := e.do(&a, "v2", "GET", "/search?query="+query+"&mode=keyword&limit=2&context_mode=session", nil, nil)
	e.must(200, code, body, "search with session context")
	var response struct {
		Results []struct {
			SessionID *string `json:"session_id"`
		} `json:"results"`
		Contexts []struct {
			SessionID string `json:"session_id"`
			LatestAt  string `json:"latest_at"`
			Items     []struct {
				Content   string `json:"content"`
				Matched   bool   `json:"matched"`
				EventDate string `json:"event_date"`
			} `json:"items"`
		} `json:"contexts"`
	}
	if err := json.Unmarshal(body, &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Contexts) != 2 || response.Contexts[0].SessionID != newSession.String() {
		t.Fatalf("expected newest session first, got contexts: %+v", response.Contexts)
	}
	var oldContext *struct {
		SessionID string `json:"session_id"`
		LatestAt  string `json:"latest_at"`
		Items     []struct {
			Content   string `json:"content"`
			Matched   bool   `json:"matched"`
			EventDate string `json:"event_date"`
		} `json:"items"`
	}
	for i := range response.Contexts {
		if response.Contexts[i].SessionID == oldSession.String() {
			oldContext = &response.Contexts[i]
		}
	}
	if oldContext == nil || len(oldContext.Items) != 3 {
		t.Fatalf("expected the matching memory with its two neighbors, got %+v", oldContext)
	}
	if oldContext.Items[0].Content != memories[0].content || oldContext.Items[1].Content != memories[1].content || oldContext.Items[2].Content != memories[2].content {
		t.Fatalf("session items not chronological: %+v", oldContext.Items)
	}
	matched := 0
	for _, item := range oldContext.Items {
		if item.Matched {
			matched++
		}
	}
	if matched == 0 {
		t.Fatalf("context did not identify any direct search match: %+v", oldContext.Items)
	}
}

func TestSearchSessionContextPutsCurrentFactBeforeSupersededValue(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	session := uuid.New()
	for _, memory := range []struct {
		content string
		date    string
	}{
		{"The staging database cluster endpoint is postgres-legacy.internal:5432", "2026-01-02T00:00:00Z"},
		{"The staging database cluster migrated to postgres-aurora-v2.internal:5432", "2026-01-03T00:00:00Z"},
	} {
		code, body := e.do(&a, "v2", "POST", "/memory", j(map[string]any{
			"content": memory.content, "memory_type": "semantic", "session_id": session.String(), "event_date": memory.date,
		}), nil)
		e.must(200, code, body, "remember database update")
	}
	query := url.QueryEscape("staging database cluster postgres endpoint")
	code, body := e.do(&a, "v2", "GET", "/search?mode=keyword&limit=2&context_mode=session&query="+query, nil, nil)
	e.must(200, code, body, "search with updated session context")
	var response struct {
		Contexts []struct {
			Items []struct {
				Content      string `json:"content"`
				IsSuperseded bool   `json:"is_superseded"`
			} `json:"items"`
		} `json:"contexts"`
	}
	if err := json.Unmarshal(body, &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Contexts) != 1 || len(response.Contexts[0].Items) != 2 {
		t.Fatalf("expected one session with both facts, got %+v", response.Contexts)
	}
	items := response.Contexts[0].Items
	if !strings.Contains(items[0].Content, "postgres-aurora") || items[0].IsSuperseded || !items[1].IsSuperseded {
		t.Fatalf("current fact should precede and mark the stale value: %+v", items)
	}
}

func TestSearchTemporalOrderingAndContradictions(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)

	t1 := "2023-01-10T10:00:00Z"
	t2 := "2023-08-20T14:00:00Z"

	// Memory 1: older statement
	body1 := j(map[string]any{
		"content":     "I lived in that apartment for 6 months",
		"memory_type": "episodic",
		"event_date":  t1,
	})
	code1, b1 := e.do(&a, "v2", "POST", "/memory", body1, nil)
	e.must(200, code1, b1, "remember older statement")

	// Memory 2: newer statement contradicting older
	body2 := j(map[string]any{
		"content":     "I lived in that apartment for 2 years",
		"memory_type": "episodic",
		"event_date":  t2,
	})
	code2, b2 := e.do(&a, "v2", "POST", "/memory", body2, nil)
	e.must(200, code2, b2, "remember newer statement")
	var oldMemory, currentMemory struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(b1, &oldMemory); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b2, &currentMemory); err != nil {
		t.Fatal(err)
	}
	var updateEdges int
	if err := e.st.Pool.QueryRow(context.Background(), `SELECT count(*) FROM memory_relations
		WHERE source_memory_id = $1 AND target_memory_id = $2 AND relation_type = 'updates'`, currentMemory.ID, oldMemory.ID).Scan(&updateEdges); err != nil {
		t.Fatal(err)
	}
	if updateEdges != 1 {
		t.Fatalf("expected save-time update edge %s -> %s, got %d", currentMemory.ID, oldMemory.ID, updateEdges)
	}

	// Conflict resolution is enabled by default; callers may still opt out.
	code, body := e.do(&a, "v2", "GET", "/search?query="+url.QueryEscape("apartment")+
		"&mode=keyword&limit=5&include_ledger=true&order=chronological", nil, nil)
	e.must(200, code, body, "search apartment")

	var resp struct {
		Results []struct {
			MemoryID     string  `json:"memory_id"`
			Content      string  `json:"content"`
			EventDate    *string `json:"event_date"`
			IsSuperseded bool    `json:"is_superseded"`
			SupersededBy *string `json:"superseded_by"`
		} `json:"results"`
		Ledger *string `json:"ledger"`
	}
	_ = json.Unmarshal(body, &resp)

	if len(resp.Results) < 2 {
		t.Fatalf("expected at least 2 results, got %d", len(resp.Results))
	}

	// Because order=chronological, results[0] should be older (t1) and results[1] newer (t2)
	if resp.Results[0].Content != "I lived in that apartment for 6 months" {
		t.Errorf("expected chronological order, first item was: %s", resp.Results[0].Content)
	}

	// Older memory must be marked as superseded
	if !resp.Results[0].IsSuperseded {
		t.Errorf("expected older memory to have is_superseded=true")
	}
	if resp.Results[0].SupersededBy == nil || *resp.Results[0].SupersededBy != resp.Results[1].MemoryID {
		t.Errorf("expected superseded_by=%s, got %v", resp.Results[1].MemoryID, resp.Results[0].SupersededBy)
	}

	// Newer memory must NOT be marked as superseded
	if resp.Results[1].IsSuperseded {
		t.Errorf("expected newer memory to have is_superseded=false")
	}

	// Ledger should be generated and contain the ledger table
	if resp.Ledger == nil || *resp.Ledger == "" {
		t.Errorf("expected ledger markdown table to be present")
	}
}

// Keyword search finds the parts of email addresses and domains (migration
// 0034), and the queries can use the full-text index.
func TestKeywordSearchFindsEmailAndDomainParts(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	e.remember(a, "Emailed jane@stripe.com about the role; see careers.acme.io", "episodic")
	for _, q := range []string{"stripe", "jane", "jane@stripe.com", "acme"} {
		code, body := e.do(&a, "v2", "GET", "/search?mode=keyword&query="+url.QueryEscape(q), nil, nil)
		e.must(200, code, body, "search "+q)
		var r struct{ Results []json.RawMessage }
		_ = json.Unmarshal(body, &r)
		if len(r.Results) != 1 {
			t.Fatalf("search %q found %d memories: %s", q, len(r.Results), body)
		}
	}

	tx, err := e.st.Pool.Begin(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	_, _ = tx.Exec(context.Background(), "SET LOCAL enable_seqscan = off")
	var plan string
	rows, _ := tx.Query(context.Background(), `EXPLAIN SELECT id FROM memories m WHERE memro_tsv(m.content) @@ plainto_tsquery('english', 'stripe')`)
	for rows.Next() {
		var line string
		_ = rows.Scan(&line)
		plan += line + "\n"
	}
	if !strings.Contains(plan, "idx_memories_tsv") {
		t.Fatalf("keyword search does not use idx_memories_tsv:\n%s", plan)
	}
}

// The fused score ranks; it doesn't measure relevance, so an unrelated query
// still gets high scores. Similarity is what a "relevant only" threshold needs
// (MR-2026-03's distractor test).
func TestSearchReturnsSimilarityForThresholds(t *testing.T) {
	e := setup(t)
	a := newAgent(t)
	e.register(a)
	for _, c := range []string{
		"The office pantry is restocked on Mondays.",
		"Visitor badges are printed at the front desk.",
		"The team retreat is in the mountains this year.",
		"The projector in room four needs an HDMI adapter.",
		"Production release freeze window starts December 15th at 18:00 UTC.",
	} {
		e.remember(a, c, "semantic")
	}
	e.waitEmbedded(a, 5)
	search := func(q string) (results []struct {
		Content    string   `json:"content"`
		Score      float32  `json:"score"`
		Similarity *float32 `json:"similarity"`
	}) {
		t.Helper()
		code, body := e.do(&a, "v2", "GET", "/search?query="+url.QueryEscape(q)+"&limit=5", nil, nil)
		e.must(200, code, body, "search "+q)
		var r struct {
			Results []struct {
				Content    string   `json:"content"`
				Score      float32  `json:"score"`
				Similarity *float32 `json:"similarity"`
			} `json:"results"`
		}
		_ = json.Unmarshal(body, &r)
		return r.Results
	}

	unrelated := search("quantum cryptography entanglement simulation algorithms")
	if len(unrelated) == 0 {
		t.Fatal("expected candidates for the unrelated query")
	}
	for _, r := range unrelated {
		if r.Similarity == nil || *r.Similarity >= 0.4 {
			t.Fatalf("unrelated result %q: similarity %v, want < 0.4", r.Content, r.Similarity)
		}
	}
	if unrelated[0].Score < 0.4 {
		t.Fatalf("expected the rank-based score to stay high (%v): the reason it can't be a threshold", unrelated[0].Score)
	}
	code, body := e.do(&a, "v2", "GET", "/search?query="+url.QueryEscape("quantum cryptography entanglement simulation algorithms")+"&limit=5&min_similarity=0.4", nil, nil)
	e.must(200, code, body, "similarity threshold")
	var abstained struct {
		Results []json.RawMessage `json:"results"`
	}
	_ = json.Unmarshal(body, &abstained)
	if len(abstained.Results) != 0 {
		t.Fatalf("unrelated query should abstain below 0.4 similarity: %s", body)
	}
	code, body = e.do(&a, "v2", "GET", "/search?query=anything&min_similarity=1.1", nil, nil)
	e.must(400, code, body, "invalid similarity threshold")

	related := search("production release freeze window date and time")
	if len(related) == 0 || related[0].Similarity == nil || *related[0].Similarity < 0.4 ||
		!strings.Contains(related[0].Content, "freeze window") {
		t.Fatalf("related query: %+v", related)
	}
}
