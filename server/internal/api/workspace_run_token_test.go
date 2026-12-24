// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func signedWorkspaceRunToken(t *testing.T, now time.Time) (string, ed25519.PublicKey, workspaceRunClaims) {
	t.Helper()
	publicKey, privateKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	taskID := "tsk_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	claims := workspaceRunClaims{
		Issuer: "memro-cloud", Audience: "memro-api", UserID: uuid.NewString(), TenantID: uuid.NewString(),
		WorkspaceID: uuid.NewString(), TaskID: taskID, RepoID: strings.Repeat("a", 64), RepoName: "memro",
		SessionID: "memro-hosted:" + taskID, IssuedAt: now.Unix(), ExpiresAt: now.Add(15 * time.Minute).Unix(),
		Scopes: []string{"rules:read", "memory:search", "coordination:workspace-dispatch", "memory:save-rules"},
	}
	header, _ := json.Marshal(map[string]string{"alg": "EdDSA", "typ": "JWT"})
	payload, _ := json.Marshal(claims)
	unsigned := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(payload)
	token := workspaceRunTokenPrefix + unsigned + "." + base64.RawURLEncoding.EncodeToString(ed25519.Sign(privateKey, []byte(unsigned)))
	return token, publicKey, claims
}

func TestWorkspaceRunTokenVerifyAndExpiry(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	token, publicKey, want := signedWorkspaceRunToken(t, now)
	got, err := verifyWorkspaceRunToken(token, publicKey, now)
	if err != nil || got.TaskID != want.TaskID || got.RepoID != want.RepoID || got.SessionID != want.SessionID {
		t.Fatalf("verify token = %#v, %v", got, err)
	}
	if _, err := verifyWorkspaceRunToken(token, publicKey, now.Add(16*time.Minute)); err == nil {
		t.Fatal("expired run token was accepted")
	}
	if _, err := verifyWorkspaceRunToken(token+"x", publicKey, now); err == nil {
		t.Fatal("tampered run token was accepted")
	}
}

func TestWorkspaceRunTokenRejectsBroadOrMalformedClaims(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	for name, mutate := range map[string]func(*workspaceRunClaims){
		"wrong audience":  func(c *workspaceRunClaims) { c.Audience = "other-api" },
		"long expiry":     func(c *workspaceRunClaims) { c.ExpiresAt = now.Add(21 * time.Minute).Unix() },
		"wrong session":   func(c *workspaceRunClaims) { c.SessionID = "another-session" },
		"invalid repo id": func(c *workspaceRunClaims) { c.RepoID = "repo" },
		"broad scope":     func(c *workspaceRunClaims) { c.Scopes = append(c.Scopes, "keys:write") },
	} {
		t.Run(name, func(t *testing.T) {
			_, privateKey, err := ed25519.GenerateKey(rand.Reader)
			if err != nil {
				t.Fatal(err)
			}
			publicKey := privateKey.Public().(ed25519.PublicKey)
			_, _, claims := signedWorkspaceRunToken(t, now)
			mutate(&claims)
			header, _ := json.Marshal(map[string]string{"alg": "EdDSA", "typ": "JWT"})
			payload, _ := json.Marshal(claims)
			unsigned := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(payload)
			token := workspaceRunTokenPrefix + unsigned + "." + base64.RawURLEncoding.EncodeToString(ed25519.Sign(privateKey, []byte(unsigned)))
			if _, err := verifyWorkspaceRunToken(token, publicKey, now); err == nil {
				t.Fatal("malformed or overbroad claims were accepted")
			}
		})
	}
}

func TestWorkspaceRunTokenRouteAndResourceScope(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	_, _, claims := signedWorkspaceRunToken(t, now)
	for _, tc := range []struct {
		method string
		path   string
		body   string
		allow  bool
	}{
		{httpMethod("GET"), "/rules?repo=memro", "", true},
		{httpMethod("GET"), "/rules?repo=other", "", false},
		{httpMethod("GET"), "/search?query=README.md&repo_id=" + claims.RepoID, "", true},
		{httpMethod("GET"), "/search?query=README.md&repo_id=" + strings.Repeat("b", 64), "", false},
		{httpMethod("GET"), "/api-keys", "", false},
		{httpMethod("POST"), "/coordination/claim", `{"resource":"memro/README.md","session_id":"` + claims.SessionID + `","repo_id":"` + claims.RepoID + `"}`, true},
		{httpMethod("POST"), "/coordination/claim", `{"resource":"other/README.md","session_id":"` + claims.SessionID + `","repo_id":"` + claims.RepoID + `"}`, false},
		{httpMethod("POST"), "/coordination/claim", `{"resource":"memro/README.md","session_id":"other","repo_id":"` + claims.RepoID + `"}`, false},
		{httpMethod("POST"), "/coordination/sync", `{"leases":[{"resource":"memro/README.md","session":"` + claims.SessionID + `","repo_id":"` + claims.RepoID + `"}]}`, true},
		{httpMethod("POST"), "/coordination/sync", `{"leases":[{"resource":"other/README.md","session":"` + claims.SessionID + `","repo_id":"` + claims.RepoID + `"}]}`, false},
		{httpMethod("POST"), "/coordination/tasks/" + claims.TaskID + "/claim", `{"machine":"workspace:` + claims.WorkspaceID + `","session":"` + claims.SessionID + `","idempotency_key":"k1"}`, true},
		{httpMethod("POST"), "/coordination/workers", `{"worker_id":"wkr_cloud","machine":"workspace:` + claims.WorkspaceID + `"}`, true},
		{httpMethod("POST"), "/coordination/workers", `{"worker_id":"wkr_cloud","machine":"subal-mbp"}`, false},
		{httpMethod("POST"), "/coordination/tasks/" + claims.TaskID + "/attempts/att_1/heartbeat", "{}", true},
		{httpMethod("POST"), "/coordination/tasks/" + claims.TaskID + "/question", `{"attempt_id":"att_1","text":"question","kind":"question"}`, true},
		{httpMethod("POST"), "/coordination/tasks/" + claims.TaskID + "/transition", `{"to":"review_required","attempt_id":"att_1"}`, true},
		{httpMethod("POST"), "/coordination/tasks/" + claims.TaskID + "/land", `{"attempt_id":"att_1"}`, true},
		{httpMethod("POST"), "/coordination/tasks/" + claims.TaskID + "/answer", `{"answer":"yes"}`, false},
		{httpMethod("POST"), "/coordination/tasks/" + claims.TaskID + "/review", `{"decision":"approve"}`, false},
		{httpMethod("POST"), "/coordination/tasks/" + claims.TaskID + "/recover", `{"action":"resume","attempt_id":"att_1"}`, false},
		{httpMethod("GET"), "/coordination/tasks/" + claims.TaskID + "/attempts/att_1/bundle", "", false},
		{httpMethod("POST"), "/memory", `{"content":"Rule for memro: always use gofmt"}`, true},
		{httpMethod("POST"), "/memory", `{"content":"unrelated account memory"}`, false},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			if got := workspaceRunRequestAllowed(req, []byte(tc.body), &claims); got != tc.allow {
				t.Fatalf("run token allowed=%v, want %v", got, tc.allow)
			}
		})
	}
}

func TestWorkspaceRunTokenRejectsUnsafeResourcePaths(t *testing.T) {
	_, _, claims := signedWorkspaceRunToken(t, time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC))
	for _, resource := range []string{"memro/../other/file.go", "memro/a/../../other/file.go", `memro\\..\\other\\file.go`} {
		t.Run(resource, func(t *testing.T) {
			if workspaceRunResourceAllowed(resource, &claims) {
				t.Fatalf("unsafe workspace resource %q was allowed", resource)
			}
		})
	}
}

func httpMethod(s string) string { return s }
