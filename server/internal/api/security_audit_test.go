// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
package api

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
	"github.com/memrohq/memro/server/internal/testdb"
)

func TestAuditRedactsSecretLikeFields(t *testing.T) {
	pool := testdb.Pool(t)
	server := &Server{store: store.New(pool)}
	r := httptest.NewRequest("POST", "/coordination/command", nil)
	resource := "repo/api_key=memro_sk_abcdefghijklmnopqrstuvwxyz123456"
	server.auditChange(r, Agent{ID: "redaction-test-agent", Via: "api_key", TenantID: uuid.Nil},
		"coordination.command.rejected", &resource, nil,
		map[string]any{"request": "Bearer abcdefghijklmnopqrstuvwxyz123456"}, "client_secret=ghp_abcdefghijklmnopqrstuvwxyz1234567890")
	var storedResource, storedAfter, reason string
	if err := pool.QueryRow(context.Background(), `SELECT resource_id,after::text,reason FROM audit_log
		WHERE agent_id='redaction-test-agent' ORDER BY created_at DESC LIMIT 1`).Scan(&storedResource, &storedAfter, &reason); err != nil {
		t.Fatal(err)
	}
	for _, raw := range []string{"memro_sk_abcdefghijklmnopqrstuvwxyz123456", "abcdefghijklmnopqrstuvwxyz123456", "ghp_abcdefghijklmnopqrstuvwxyz1234567890"} {
		if strings.Contains(storedResource+storedAfter+reason, raw) {
			t.Fatalf("audit row contains secret-like value %q: resource=%q after=%s reason=%q", raw, storedResource, storedAfter, reason)
		}
	}
	if !strings.Contains(storedResource, redactedSecret) || !strings.Contains(storedAfter, redactedSecret) || !strings.Contains(reason, redactedSecret) {
		t.Fatalf("audit row did not preserve redaction markers: resource=%q after=%s reason=%q", storedResource, storedAfter, reason)
	}
}

func TestRedactorCoversRequestedSecretFormats(t *testing.T) {
	for _, secret := range []string{
		"re_abcdefghijklmnopqrstuvwxyz123456",
		"rk_" + "live_" + strings.Repeat("a", 24),
		"xapp-1-A1234567890-1234567890-abcdef",
		"ya29.abcdefghijklmnopqrstuvwxyz1234567890",
		"-----BEGIN OPENSSH PRIVATE KEY-----\nopenssh-key-v1\nsecret-material\n-----END OPENSSH PRIVATE KEY-----",
	} {
		if got := redactSecretText(secret); got != redactedSecret {
			t.Errorf("redactSecretText(%q) = %q, want %q", secret, got, redactedSecret)
		}
	}
}
