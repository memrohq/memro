// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package embed

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"
)

func TestLocalBGEEmbedsEveryPieceWithoutDroppingNeighbors(t *testing.T) {
	texts := []string{"before", strings.Repeat("猫🙃", 250) + "tail", "after"}
	var joined strings.Builder
	model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Input []string }
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		var data []map[string]any
		for i, text := range req.Input {
			if len(text) > 480 || strings.ContainsRune(text, utf8.RuneError) {
				http.Error(w, "input too large", 500)
				return
			}
			joined.WriteString(text)
			v := []float32{1, 0}
			if strings.Contains(text, "tail") || text == "after" {
				v = []float32{0, 1}
			}
			data = append(data, map[string]any{"index": i, "embedding": v})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": data})
	}))
	defer model.Close()
	p := New("openai", "bge-small-en-v1.5-q8_0", "local-only", "", model.URL, 0)
	vec, err := p.EmbedBatch(t.Context(), texts)
	if err != nil {
		t.Fatal(err)
	}
	if len(vec) != 3 || vec[0][0] != 1 || vec[2][1] != 1 || vec[1][1] <= 0 || vec[1][0] <= 0 {
		t.Fatalf("bad order or lost tail: %v", vec)
	}
	if math.Abs(math.Hypot(float64(vec[1][0]), float64(vec[1][1]))-1) > 1e-5 {
		t.Fatal("mean is not normalized")
	}
	model.Close()
	if joined.String() != strings.Join(texts, "") {
		t.Fatal("lost input bytes")
	}
}

func TestLocalChunkingLeavesOtherModelsAloneAndStopsOnError(t *testing.T) {
	for _, name := range []string{"text-embedding-3-small", "bge-small-en-v1.5-q8_0"} {
		t.Run(name, func(t *testing.T) {
			var calls atomic.Int32
			model := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				var req struct{ Input []string }
				_ = json.NewDecoder(r.Body).Decode(&req)
				if name == "text-embedding-3-small" && len(req.Input) != 1 {
					t.Error("split hosted request")
				}
				http.Error(w, "unavailable", 503)
			}))
			defer model.Close()
			p := New("openai", name, "test", "", model.URL, 0)
			if _, err := p.EmbedBatch(context.Background(), []string{strings.Repeat("a", 30000)}); err == nil || calls.Load() != 1 {
				t.Fatal("unexpected retry")
			}
		})
	}
}
