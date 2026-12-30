// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"net/http/httptest"
	"strings"
	"testing"
)

func TestClientOfNamesTheClientWithoutVersions(t *testing.T) {
	for ua, want := range map[string]string{
		"python-httpx/0.27.0": "api_key · python-httpx",
		"node":                "api_key · node",
		"Mozilla/5.0 (Macintosh; Intel Mac OS X)": "api_key · Mozilla",
		"":                                "api_key",
		"claude-code (external, cli)":     "api_key · claude-code",
		strings.Repeat("x", 100) + "/1.0": "api_key · " + strings.Repeat("x", 40),
	} {
		r := httptest.NewRequest("GET", "/", nil)
		if ua != "" {
			r.Header.Set("User-Agent", ua)
		} else {
			r.Header.Del("User-Agent")
		}
		if got := clientOf(Agent{Via: "api_key"}, r); got != want {
			t.Errorf("clientOf(%q) = %q, want %q", ua, got, want)
		}
	}
}
