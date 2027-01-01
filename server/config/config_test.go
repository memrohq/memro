// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package config

import "testing"

func TestPEMFromEnv(t *testing.T) {
	want := "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----"
	for _, in := range []string{want, `-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----`, "  " + want + "\n"} {
		if got := pemFromEnv(in); got != want {
			t.Fatalf("pemFromEnv(%q) = %q", in, got)
		}
	}
}

func TestConnectorCallbackDefault(t *testing.T) {
	t.Setenv("APP_URL", "https://app.example.com/")
	if got := Load().Connectors.CallbackBaseURL; got != "https://app.example.com/api" {
		t.Fatalf("callback base %q", got)
	}
}

func TestSearchMaxPerSessionDefaultAndOverride(t *testing.T) {
	t.Setenv("SEARCH_MAX_PER_SESSION", "")
	cfg := Load()
	if got := cfg.SearchMaxPerSession; got != 2 {
		t.Fatalf("default search max per session = %d, want 2", got)
	}
	if !cfg.SearchMMREnabled {
		t.Fatal("MMR diversity should be enabled by default")
	}
	t.Setenv("SEARCH_MAX_PER_SESSION", "4")
	if got := Load().SearchMaxPerSession; got != 4 {
		t.Fatalf("configured search max per session = %d, want 4", got)
	}
	t.Setenv("SEARCH_MMR_ENABLED", "false")
	if got := Load().SearchMMREnabled; got {
		t.Fatal("SEARCH_MMR_ENABLED=false should disable MMR")
	}
}

func TestSearchMinimumSimilarityConfig(t *testing.T) {
	t.Setenv("SEARCH_MIN_SIMILARITY", "0.37")
	if got := Load().SearchMinSimilarity; got != 0.37 {
		t.Fatalf("minimum similarity = %v, want 0.37", got)
	}
	t.Setenv("SEARCH_MIN_SIMILARITY", "1.5")
	if got := Load().SearchMinSimilarity; got != 0 {
		t.Fatalf("out-of-range minimum similarity = %v, want disabled", got)
	}
}

func TestExperimentalSearchFlagsDefaultOff(t *testing.T) {
	t.Setenv("SEARCH_RERANK_ENABLED", "")
	t.Setenv("SEARCH_QUERY_DECOMPOSITION", "")
	cfg := Load()
	if cfg.SearchRerankEnabled || cfg.SearchDecompose {
		t.Fatalf("experimental search flags should be off by default: %+v", cfg)
	}
	t.Setenv("SEARCH_RERANK_ENABLED", "true")
	t.Setenv("SEARCH_RERANK_URL", "http://127.0.0.1:18092/rerank")
	t.Setenv("SEARCH_QUERY_DECOMPOSITION", "true")
	cfg = Load()
	if !cfg.SearchRerankEnabled || !cfg.SearchDecompose || cfg.SearchRerankURL == "" {
		t.Fatalf("experimental search flags not loaded: %+v", cfg)
	}
}

func TestMemoryUpdateDetectionDefaultsOn(t *testing.T) {
	t.Setenv("MEMORY_UPDATE_DETECTION", "")
	if !Load().MemoryUpdateDetection {
		t.Fatal("save-time contradiction detection should be on by default")
	}
	t.Setenv("MEMORY_UPDATE_DETECTION", "false")
	if Load().MemoryUpdateDetection {
		t.Fatal("MEMORY_UPDATE_DETECTION=false should disable save-time checks")
	}
}

func TestOwnerSearchLimit(t *testing.T) {
	for input, want := range map[string]int{"": 0, "-1": 0, "bad": 0, "3": 3} {
		t.Setenv("SEARCH_OWNER_LIMIT", input)
		if got := Load().SearchOwnerLimit; got != want {
			t.Errorf("%q: got %d want %d", input, got, want)
		}
	}
}

func TestRuntimeDatabaseSettings(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://app")
	t.Setenv("MEMRO_REQUIRE_RLS", "true")
	cfg := Load()
	if !cfg.RequireRLS || cfg.DatabaseURL != "postgres://app" {
		t.Fatal("runtime role settings not loaded")
	}
}
