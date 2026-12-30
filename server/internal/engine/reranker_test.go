// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHTTPRerankerReturnsAlignedScores(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Query     string   `json:"query"`
			Documents []string `json:"documents"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if body.Query != "where did we move" || len(body.Documents) != 2 {
			t.Errorf("unexpected rerank request: %+v", body)
		}
		_, _ = fmt.Fprint(w, `{"scores":[0.8,0.1]}`)
	}))
	defer server.Close()
	r := NewHTTPReranker(server.URL)
	scores, err := r.Score(context.Background(), "where did we move", []string{"moved to Lisbon", "favorite lunch"})
	if err != nil || len(scores) != 2 || scores[0] != .8 || scores[1] != .1 {
		t.Fatalf("scores=%v err=%v", scores, err)
	}
}

func TestHTTPRerankerRejectsWrongNumberOfScores(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprint(w, `{"scores":[0.8]}`)
	}))
	defer server.Close()
	_, err := NewHTTPReranker(server.URL).Score(context.Background(), "q", []string{"a", "b"})
	if err == nil || !strings.Contains(err.Error(), "wrong number") {
		t.Fatalf("expected score count error, got %v", err)
	}
}
