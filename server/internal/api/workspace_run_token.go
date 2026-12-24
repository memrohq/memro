// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

const workspaceRunTokenPrefix = "memro_run_"

var workspaceRepoIDPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var workspaceRepoNamePattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,100}$`)

// workspaceRunClaims is the signed, task-scoped identity Cloud issues to a
// leased host. It contains identifiers and a short task session, never a
// provider credential or reusable Memro member key.
type workspaceRunClaims struct {
	Issuer      string   `json:"iss"`
	Audience    string   `json:"aud"`
	UserID      string   `json:"sub"`
	TenantID    string   `json:"tenant_id"`
	WorkspaceID string   `json:"workspace_id"`
	TaskID      string   `json:"task_id"`
	RepoID      string   `json:"repo_id"`
	RepoName    string   `json:"repo_name"`
	SessionID   string   `json:"session_id"`
	IssuedAt    int64    `json:"iat"`
	ExpiresAt   int64    `json:"exp"`
	Scopes      []string `json:"scope"`
}

func decodeWorkspaceRunPublicKey(raw string) (ed25519.PublicKey, error) {
	key, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return nil, errors.New("invalid workspace run public key")
	}
	return ed25519.PublicKey(key), nil
}

func verifyWorkspaceRunToken(raw string, key ed25519.PublicKey, now time.Time) (workspaceRunClaims, error) {
	var claims workspaceRunClaims
	if len(raw) > 4096 || !strings.HasPrefix(raw, workspaceRunTokenPrefix) {
		return claims, errors.New("invalid run token")
	}
	parts := strings.Split(strings.TrimPrefix(raw, workspaceRunTokenPrefix), ".")
	if len(parts) != 3 {
		return claims, errors.New("invalid run token")
	}
	headerJSON, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return claims, errors.New("invalid run token")
	}
	var header struct {
		Algorithm string `json:"alg"`
		Type      string `json:"typ"`
	}
	if json.Unmarshal(headerJSON, &header) != nil || header.Algorithm != "EdDSA" || header.Type != "JWT" {
		return claims, errors.New("invalid run token")
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(signature) != ed25519.SignatureSize || !ed25519.Verify(key, []byte(parts[0]+"."+parts[1]), signature) {
		return claims, errors.New("invalid run token")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || json.Unmarshal(payload, &claims) != nil {
		return claims, errors.New("invalid run token")
	}
	if err := claims.validate(now); err != nil {
		return workspaceRunClaims{}, err
	}
	return claims, nil
}

func (c workspaceRunClaims) validate(now time.Time) error {
	userID, userErr := uuid.Parse(c.UserID)
	_, tenantErr := uuid.Parse(c.TenantID)
	workspaceID, workspaceErr := uuid.Parse(c.WorkspaceID)
	taskID, taskErr := uuid.Parse(strings.TrimPrefix(c.TaskID, "tsk_"))
	if c.Issuer != "memro-cloud" || c.Audience != "memro-api" || userErr != nil || userID == uuid.Nil || tenantErr != nil || workspaceErr != nil || workspaceID == uuid.Nil || taskErr != nil || taskID == uuid.Nil || !strings.HasPrefix(c.TaskID, "tsk_") {
		return errors.New("invalid run token claims")
	}
	if !workspaceRepoIDPattern.MatchString(c.RepoID) || !workspaceRepoNamePattern.MatchString(c.RepoName) || c.SessionID != "memro-hosted:"+c.TaskID {
		return errors.New("invalid run token scope")
	}
	issued := time.Unix(c.IssuedAt, 0)
	expires := time.Unix(c.ExpiresAt, 0)
	if c.IssuedAt <= 0 || c.ExpiresAt <= c.IssuedAt || expires.Sub(issued) > 20*time.Minute || issued.After(now.Add(30*time.Second)) || !now.Before(expires) {
		return errors.New("expired or invalid run token lifetime")
	}
	if len(c.Scopes) == 0 || len(c.Scopes) > 4 {
		return errors.New("invalid run token scopes")
	}
	allowed := map[string]bool{"rules:read": true, "memory:search": true, "coordination:task": true, "coordination:workspace-dispatch": true, "memory:save-rules": true}
	seen := map[string]bool{}
	for _, scope := range c.Scopes {
		if !allowed[scope] || seen[scope] {
			return errors.New("invalid run token scopes")
		}
		seen[scope] = true
	}
	return nil
}

func workspaceRunRequestAllowed(r *http.Request, raw []byte, claims *workspaceRunClaims) bool {
	if claims == nil {
		return false
	}
	has := func(scope string) bool {
		for _, got := range claims.Scopes {
			if got == scope {
				return true
			}
		}
		return false
	}
	coordinationAllowed := has("coordination:task") || has("coordination:workspace-dispatch")
	// Hosted task workers receive a short-lived token scoped to one task and
	// workspace. They can claim that workspace task, perform fenced worker
	// writes, and request its approved attempt-scoped bundle, but never create
	// tasks, answer, review, or recover.
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if r.Method == http.MethodPost && len(parts) == 2 && parts[0] == "coordination" && parts[1] == "workers" && has("coordination:workspace-dispatch") {
		var req struct {
			WorkerID string `json:"worker_id"`
			Machine  string `json:"machine"`
		}
		return json.Unmarshal(raw, &req) == nil && req.WorkerID != "" && req.Machine == "workspace:"+claims.WorkspaceID
	}
	if len(parts) >= 3 && parts[0] == "coordination" && parts[1] == "tasks" && parts[2] == claims.TaskID && has("coordination:workspace-dispatch") {
		workspaceMachine := "workspace:" + claims.WorkspaceID
		if r.Method == http.MethodGet && len(parts) == 3 {
			return true
		}
		if r.Method == http.MethodPost && len(parts) == 4 && parts[3] == "claim" {
			var req struct {
				Machine        string `json:"machine"`
				Session        string `json:"session"`
				IdempotencyKey string `json:"idempotency_key"`
			}
			return json.Unmarshal(raw, &req) == nil && req.Machine == workspaceMachine && req.Session == claims.SessionID && req.IdempotencyKey != ""
		}
		if r.Method == http.MethodPost && len(parts) == 6 && parts[3] == "attempts" && parts[5] == "heartbeat" {
			return true
		}
		if r.Method == http.MethodPost && len(parts) == 4 && parts[3] == "transition" {
			var req struct {
				AttemptID string `json:"attempt_id"`
				To        string `json:"to"`
			}
			return json.Unmarshal(raw, &req) == nil && req.AttemptID != "" && (req.To == "running" || req.To == "waiting_for_input" || req.To == "review_required" || req.To == "completed" || req.To == "failed")
		}
		if r.Method == http.MethodPost && len(parts) == 4 && parts[3] == "question" {
			var req struct {
				AttemptID string `json:"attempt_id"`
			}
			return json.Unmarshal(raw, &req) == nil && req.AttemptID != ""
		}
		if r.Method == http.MethodPost && len(parts) == 4 && parts[3] == "land" {
			var req struct {
				AttemptID string `json:"attempt_id"`
			}
			return json.Unmarshal(raw, &req) == nil && req.AttemptID != ""
		}
	}
	switch r.Method + " " + r.URL.Path {
	case "GET /auth/whoami":
		return true
	case "GET /rules":
		return has("rules:read") && r.URL.Query().Get("repo") == claims.RepoName
	case "GET /search":
		return has("memory:search") && r.URL.Query().Get("repo_id") == claims.RepoID
	case "POST /memory":
		var req struct {
			Content string `json:"content"`
		}
		return has("memory:save-rules") && json.Unmarshal(raw, &req) == nil && strings.HasPrefix(req.Content, "Rule for "+claims.RepoName+": ")
	case "GET /coordination/active", "GET /coordination/stream":
		return coordinationAllowed
	case "POST /coordination/claim", "POST /coordination/heartbeat", "POST /coordination/release", "POST /coordination/handoff":
		if !coordinationAllowed {
			return false
		}
		var req struct {
			Resource  string `json:"resource"`
			SessionID string `json:"session_id"`
			RepoID    string `json:"repo_id"`
		}
		if json.Unmarshal(raw, &req) != nil || req.SessionID != claims.SessionID || (req.RepoID != "" && req.RepoID != claims.RepoID) {
			return false
		}
		return workspaceRunResourceAllowed(req.Resource, claims)
	case "POST /coordination/events":
		if !coordinationAllowed {
			return false
		}
		var req struct {
			Events []struct {
				Session  string `json:"session"`
				Resource string `json:"resource"`
			} `json:"events"`
		}
		if json.Unmarshal(raw, &req) != nil || len(req.Events) == 0 || len(req.Events) > 50 {
			return false
		}
		for _, event := range req.Events {
			if event.Session != claims.SessionID || (event.Resource != "" && !workspaceRunResourceAllowed(event.Resource, claims)) {
				return false
			}
		}
		return true
	case "POST /coordination/sync":
		if !coordinationAllowed {
			return false
		}
		var req struct {
			Leases []struct {
				Session  string `json:"session"`
				Resource string `json:"resource"`
				RepoID   string `json:"repo_id"`
			} `json:"leases"`
			Events []struct {
				Session  string `json:"session"`
				Resource string `json:"resource"`
			} `json:"events"`
		}
		if json.Unmarshal(raw, &req) != nil || len(req.Leases) > 5000 || len(req.Events) > 200 {
			return false
		}
		for _, lease := range req.Leases {
			if lease.Session != claims.SessionID || lease.RepoID != claims.RepoID || !workspaceRunResourceAllowed(lease.Resource, claims) {
				return false
			}
		}
		for _, event := range req.Events {
			if event.Session != claims.SessionID || (event.Resource != "" && !workspaceRunResourceAllowed(event.Resource, claims)) {
				return false
			}
		}
		return true
	default:
		return false
	}
}

func workspaceRunResourceAllowed(resource string, claims *workspaceRunClaims) bool {
	if resource == "agents/"+claims.SessionID {
		return true
	}
	prefix := claims.RepoName + "/"
	if !strings.HasPrefix(resource, prefix) || len(resource) == len(prefix) || strings.Contains(resource, `\`) {
		return false
	}
	for _, part := range strings.Split(strings.TrimPrefix(resource, prefix), "/") {
		if part == "" || part == "." || part == ".." {
			return false
		}
	}
	return true
}

func workspaceRunResourceVisible(resource, intent string, claims *workspaceRunClaims) bool {
	if workspaceRunResourceAllowed(resource, claims) {
		return true
	}
	if !strings.HasPrefix(resource, "agents/") {
		return false
	}
	status := strings.SplitN(intent, " [", 2)[0]
	parts := strings.SplitN(status, " · ", 3)
	return len(parts) >= 2 && parts[1] == claims.RepoName
}
