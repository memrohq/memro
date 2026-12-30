// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Invalid uploads should be rejected without needing a store or consuming quota.
func TestSaveSkillValidatesUploadBeforeStorage(t *testing.T) {
	const fakeCredential = "Authorization: Bearer memro_sk_0123456789abcdef0123456789abcdef"
	for _, tc := range []struct {
		name   string
		field  string
		value  any
		status int
	}{
		{"blank description", "description", "  \n\t", http.StatusBadRequest},
		{"long description", "description", strings.Repeat("界", 1025), http.StatusBadRequest},
		{"long tool name", "from", strings.Repeat("x", 41), http.StatusBadRequest},
		{"long file", "file", strings.Repeat("界", maxSkillFile+1), http.StatusBadRequest},
		{"too many topics", "topics", strings.Fields(strings.Repeat("ops ", 11)), http.StatusBadRequest},
		{"credential in description", "description", fakeCredential, http.StatusUnprocessableEntity},
		{"credential in file", "file", fakeCredential, http.StatusUnprocessableEntity},
	} {
		t.Run(tc.name, func(t *testing.T) {
			payload := map[string]any{"description": "Release steps", "file": "Run checks.", "from": "hermes"}
			payload[tc.field] = tc.value
			raw, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest(http.MethodPut, "/skills/release", nil)
			r.SetPathValue("name", "release")
			ctx := context.WithValue(r.Context(), agentKey, Agent{})
			r = r.WithContext(context.WithValue(ctx, bodyKey, raw))
			w := httptest.NewRecorder()
			new(Server).saveSkill(w, r)
			if w.Code != tc.status {
				t.Fatalf("status = %d, want %d", w.Code, tc.status)
			}
			if strings.Contains(w.Body.String(), "memro_sk_") {
				t.Fatal("validation response echoed the credential")
			}
		})
	}
}
