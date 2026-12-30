// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestWriteJSONUsesExplicitUTF8Charset(t *testing.T) {
	w := httptest.NewRecorder()
	writeJSON(w, 200, map[string]string{"label": "working · repo — tâche"})
	if got := w.Header().Get("Content-Type"); got != "application/json; charset=utf-8" {
		t.Fatalf("Content-Type = %q", got)
	}
	if !strings.Contains(w.Body.String(), "working · repo — tâche") {
		t.Fatalf("JSON body lost UTF-8 text: %q", w.Body.String())
	}
}
