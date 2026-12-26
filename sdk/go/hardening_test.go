// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package memro

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSaveTightensAnExistingIdentityFile(t *testing.T) {
	kp, err := GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "identity.json")
	if err := os.WriteFile(path, []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := NewAgent(kp.PublicKey, kp.PrivateKey, nil).Save(path); err != nil {
		t.Fatal(err)
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v, want 0600", info.Mode().Perm())
	}
}

func TestPathSegmentsAreEscapedAndResponsesBounded(t *testing.T) {
	var got string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.URL.EscapedPath()
		if strings.Contains(r.URL.Path, "big") {
			w.Write([]byte(`"` + strings.Repeat("x", maxResponseBytes+10) + `"`))
			return
		}
		w.Write([]byte(`{}`))
	}))
	defer srv.Close()
	c := NewClient(&ClientOptions{BaseURL: srv.URL, APIKey: "memro_sk_test"})
	_, _ = c.DeleteMemory(context.Background(), "../admin?x=1", nil)
	if !strings.HasPrefix(got, "/memory/") || strings.Contains(got, "/admin") {
		t.Fatalf("id escaped from its segment: %q", got)
	}
	if _, err := c.DeleteMemory(context.Background(), "big", nil); err == nil || !strings.Contains(err.Error(), "larger than") {
		t.Fatalf("oversize response: %v", err)
	}
}

func TestProofOfWorkIsBoundedAndCancellable(t *testing.T) {
	if _, err := SolvePowContext(context.Background(), "pk", MaxPowDifficulty+1); err == nil {
		t.Fatal("a server-chosen difficulty above the cap must be refused")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := SolvePowContext(ctx, "pk", MaxPowDifficulty); err == nil {
		t.Fatal("a cancelled solve must stop")
	}
	if p, err := SolvePowContext(context.Background(), "pk", 4); err != nil || p.Nonce == "" {
		t.Fatalf("easy proof: %v", err)
	}
}
