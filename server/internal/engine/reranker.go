// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

// Reranker scores query/document pairs with a local CPU-friendly cross-encoder.
// Implementations must preserve input order in the returned scores.
type Reranker interface {
	Score(context.Context, string, []string) ([]float32, error)
}

type HTTPReranker struct {
	URL    string
	Client *http.Client
}

func NewHTTPReranker(url string) *HTTPReranker {
	return &HTTPReranker{URL: url, Client: &http.Client{Timeout: 3 * time.Second}}
}

func (r *HTTPReranker) Score(ctx context.Context, query string, documents []string) ([]float32, error) {
	if r == nil || r.URL == "" {
		return nil, errors.New("cross-encoder URL is empty")
	}
	payload, err := json.Marshal(map[string]any{"query": query, "documents": documents})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.URL, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	client := r.Client
	if client == nil {
		client = &http.Client{Timeout: 3 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errors.New("cross-encoder returned a non-success status")
	}
	var body struct {
		Scores []float32 `json:"scores"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, err
	}
	if len(body.Scores) != len(documents) {
		return nil, errors.New("cross-encoder returned the wrong number of scores")
	}
	return body.Scores, nil
}
