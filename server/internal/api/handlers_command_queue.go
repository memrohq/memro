// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
package api

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/store"
)

const maxRemoteCommandTTL = 15 * time.Minute

// Field order is alphabetical, matching the runner's canonical JSON contract.
type remoteCommandPayload struct {
	Action       string `json:"action"`
	ActionDigest string `json:"action_digest,omitempty"`
	AgentID      string `json:"agent_id"`
	AttemptID    string `json:"attempt_id,omitempty"`
	CommandID    string `json:"command_id"`
	ExpiresAt    int64  `json:"expires_at"`
	Generation   string `json:"generation"`
	MachineID    string `json:"machine_id"`
	RequestID    string `json:"request_id,omitempty"`
	RunID        string `json:"run_id"`
	SenderID     string `json:"sender_id"`
	SessionID    string `json:"session_id"`
	Text         string `json:"text,omitempty"`
}

type remoteRunCard struct {
	AgentID      string   `json:"agent_id"`
	OwnerID      string   `json:"owner_id"`
	RunID        string   `json:"run_id"`
	SessionID    string   `json:"session_id"`
	Generation   string   `json:"generation"`
	AttemptID    string   `json:"attempt_id"`
	RequestID    string   `json:"request_id"`
	ActionDigest string   `json:"action_digest"`
	TeamControl  bool     `json:"team_control"`
	Delegates    []string `json:"delegates"`
	ProjectID    string   `json:"project_id"`
}

// POST /coordination/commands. The person identity is resolved from the
// authenticated session; sender_id in the request is never trusted.
func (s *Server) coordinationCommandCreate(w http.ResponseWriter, r *http.Request) {
	a, ok := s.taskAgent(w, r, agentFrom(r))
	if !ok {
		return
	}
	if a.Via != "session" || a.UserID == nil || a.RunClaims != nil {
		httpError(w, http.StatusForbidden, "remote commands require a signed-in person")
		return
	}
	var req struct {
		CommandID    string          `json:"command_id"`
		MachineID    string          `json:"machine_id"`
		RunID        string          `json:"run_id"`
		AgentID      string          `json:"agent_id"`
		SessionID    string          `json:"session_id"`
		Generation   string          `json:"generation"`
		AttemptID    string          `json:"attempt_id"`
		Action       string          `json:"action"`
		Text         string          `json:"text"`
		RequestID    string          `json:"request_id"`
		ActionDigest string          `json:"action_digest"`
		ExpiresAt    json.RawMessage `json:"expires_at"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	req.CommandID = strings.TrimSpace(req.CommandID)
	req.MachineID = strings.ToLower(strings.TrimSpace(req.MachineID))
	if req.CommandID == "" || len(req.CommandID) > 200 || req.MachineID == "" || len(req.MachineID) > 100 ||
		req.RunID == "" || req.AgentID == "" || req.SessionID == "" || req.Generation == "" {
		httpError(w, http.StatusBadRequest, "command_id, machine_id and complete run identity are required")
		return
	}
	if len(req.Text) > 10000 || len(req.RequestID) > 200 || len(req.ActionDigest) > 256 || len(req.AttemptID) > 200 {
		httpError(w, http.StatusBadRequest, "remote command fields are too long")
		return
	}
	switch req.Action {
	case "prompt":
		if strings.TrimSpace(req.Text) == "" {
			httpError(w, http.StatusBadRequest, "prompt text is required")
			return
		}
	case "approve", "deny":
		if req.RequestID == "" || req.ActionDigest == "" {
			httpError(w, http.StatusBadRequest, "approval commands require request_id and action_digest")
			return
		}
	case "stop":
	default:
		httpError(w, http.StatusBadRequest, "action must be prompt, approve, deny or stop")
		return
	}
	expiresAt, ok := commandExpiry(req.ExpiresAt)
	if !ok || !expiresAt.After(time.Now()) || expiresAt.After(time.Now().Add(maxRemoteCommandTTL)) {
		httpError(w, http.StatusBadRequest, "expires_at must be within the next 15 minutes")
		return
	}
	scope := coordinationScope(a)
	targetAgentID, repoID, rawStatus, found, err := s.store.CommandRun(r.Context(), scope, req.MachineID, req.SessionID)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read target run")
		return
	}
	var target remoteRunCard
	if !found || json.Unmarshal(rawStatus, &target) != nil || target.AgentID == "" || target.AgentID != req.AgentID ||
		target.RunID != req.RunID || target.SessionID != req.SessionID || target.Generation != req.Generation ||
		(target.AttemptID != "" && target.AttemptID != req.AttemptID) || targetAgentID != req.AgentID {
		s.auditCommandRefusal(r, a, req.CommandID, req.Action, req.MachineID, req.RunID, req.AgentID, req.SessionID, "target run identity is stale or unavailable")
		httpError(w, http.StatusConflict, "target run identity is stale or unavailable")
		return
	}
	if (req.Action == "approve" || req.Action == "deny") && (target.RequestID != req.RequestID || target.ActionDigest != req.ActionDigest) {
		s.auditCommandRefusal(r, a, req.CommandID, req.Action, req.MachineID, req.RunID, req.AgentID, req.SessionID, "approval request changed")
		httpError(w, http.StatusConflict, "approval request identity is stale")
		return
	}
	ownerID := target.OwnerID
	if ownerID == "" {
		identity, lookupErr := s.store.GetIdentity(r.Context(), target.AgentID)
		if lookupErr != nil || identity == nil || identity.UserID == nil {
			httpError(w, http.StatusForbidden, "target run owner is unavailable")
			return
		}
		ownerID = identity.UserID.String()
	}
	userID := a.UserID.String()
	projectID := target.ProjectID
	if projectID == "" {
		projectID = repoID
	}
	allowed := remoteActionAllowed(req.Action, userID, ownerID, a.Team, a.TeamRole, target, projectID)
	if !allowed {
		s.auditCommandRefusal(r, a, req.CommandID, req.Action, req.MachineID, req.RunID, req.AgentID, req.SessionID, "role or run policy refused command")
		httpError(w, http.StatusForbidden, "your role is not allowed to control this run")
		return
	}
	payload := remoteCommandPayload{Action: req.Action, ActionDigest: req.ActionDigest, AgentID: req.AgentID,
		AttemptID: req.AttemptID, CommandID: req.CommandID, ExpiresAt: expiresAt.UnixMilli(), Generation: req.Generation,
		MachineID: req.MachineID, RequestID: req.RequestID, RunID: req.RunID, SenderID: userID,
		SessionID: req.SessionID, Text: req.Text}
	payloadJSON, err := canonicalJSON(payload)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to encode command")
		return
	}
	queued, created, err := s.store.EnqueueCommand(r.Context(), scope, userID, req.CommandID, req.MachineID, payloadJSON, expiresAt)
	if errors.Is(err, store.ErrCommandPayloadConflict) {
		httpError(w, http.StatusConflict, "command_id was already used with a different payload")
		return
	}
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to queue command")
		return
	}
	if created {
		id := req.CommandID
		s.auditChange(r, a, "coordination.command.queued", &id, nil, map[string]any{"action": req.Action, "machine_id": req.MachineID,
			"run_id": req.RunID, "agent_id": req.AgentID, "session_id": req.SessionID, "generation": req.Generation, "status": queued.Status}, "")
		s.changed(scope)
	}
	writeRedactedJSON(w, http.StatusOK, map[string]any{"command_id": req.CommandID, "status": queued.Status, "expires_at": queued.ExpiresAt})
}

// GET /coordination/commands?machine_id=<id>. A dedicated machine API key is
// the HMAC secret and is never persisted by the server.
func (s *Server) coordinationCommandPoll(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if a.Via != "api_key" {
		httpError(w, http.StatusForbidden, "runner polling requires its machine API key")
		return
	}
	if a.KeyID == nil {
		httpError(w, http.StatusForbidden, "runner API key identity is unavailable")
		return
	}
	machineID := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("machine_id")))
	if machineID == "" || len(machineID) > 100 {
		httpError(w, http.StatusBadRequest, "machine_id is required")
		return
	}
	scope := coordinationScope(a)
	registeredAgent, registeredKeyID, found, err := s.store.MachineSyncAgent(r.Context(), scope, machineID)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to verify machine")
		return
	}
	if !found || registeredAgent == "" || registeredAgent != a.ID || registeredKeyID != a.KeyID.String() {
		httpError(w, http.StatusForbidden, "machine is not registered to this runner identity")
		return
	}
	secret := runnerBearerKey(r)
	if secret == "" {
		httpError(w, http.StatusUnauthorized, "machine API key is required")
		return
	}
	commands, expired, err := s.store.PullCommands(r.Context(), scope, machineID, 100)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to poll commands")
		return
	}
	for _, transition := range expired {
		s.auditCommandTransition(r, a, transition)
		s.changed(scope)
	}
	out := make([]map[string]any, 0, len(commands))
	for _, command := range commands {
		var payload remoteCommandPayload
		if err := decodeRedactedJSON(command.Payload, &payload); err != nil {
			continue
		}
		allowed, reason := s.remoteCommandStillAuthorized(r, a, scope, machineID, payload)
		if !allowed {
			transition, err := s.store.RecordCommandReceipt(r.Context(), scope, a.ID, a.KeyID.String(), payload.CommandID, "rejected", reason)
			if err == nil && transition.Changed {
				s.auditCommandTransition(r, a, *transition)
				s.changed(scope)
			}
			continue
		}
		canonical, err := canonicalJSON(payload)
		if err != nil {
			continue
		}
		mac := hmac.New(sha256.New, []byte(secret))
		_, _ = mac.Write(canonical)
		var signed map[string]any
		_ = json.Unmarshal(canonical, &signed)
		signed["signature"] = hex.EncodeToString(mac.Sum(nil))
		out = append(out, signed)
		if command.Transitioned {
			s.auditCommandTransition(r, a, store.CommandTransition{CommandID: payload.CommandID, MachineID: machineID,
				Action: payload.Action, Status: "delivered", Changed: true})
			s.changed(scope)
		}
	}
	writeRedactedJSON(w, http.StatusOK, map[string]any{"commands": out})
}

// POST /coordination/commands/receipt. The command's machine is resolved from
// the authenticated runner identity because the #309 receipt has no machine_id.
func (s *Server) coordinationCommandReceipt(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if a.Via != "api_key" {
		httpError(w, http.StatusForbidden, "runner receipts require a machine API key")
		return
	}
	if a.KeyID == nil {
		httpError(w, http.StatusForbidden, "runner API key identity is unavailable")
		return
	}
	var req struct {
		CommandID string `json:"command_id"`
		Status    string `json:"status"`
		Reason    string `json:"reason"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	req.CommandID = strings.TrimSpace(req.CommandID)
	if req.CommandID == "" || len(req.CommandID) > 200 || len(req.Reason) > 1000 || !slices.Contains([]string{"applied", "failed", "rejected"}, req.Status) {
		httpError(w, http.StatusBadRequest, "command_id, a valid receipt status and a reason up to 1000 characters are required")
		return
	}
	transition, err := s.store.RecordCommandReceipt(r.Context(), coordinationScope(a), a.ID, a.KeyID.String(), req.CommandID, req.Status, req.Reason)
	if errors.Is(err, store.ErrCommandNotFound) {
		httpError(w, http.StatusNotFound, "command not found for this runner")
		return
	}
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to record command receipt")
		return
	}
	if transition.Changed {
		s.auditCommandTransition(r, a, *transition)
		s.changed(coordinationScope(a))
	}
	writeRedactedJSON(w, http.StatusOK, map[string]any{"command_id": transition.CommandID, "status": transition.Status, "reason": transition.Reason})
}

func (s *Server) auditCommandTransition(r *http.Request, a Agent, transition store.CommandTransition) {
	id := transition.CommandID
	s.auditChange(r, a, "coordination.command."+transition.Status, &id, nil, map[string]any{"action": transition.Action,
		"machine_id": transition.MachineID, "status": transition.Status}, transition.Reason)
}

func (s *Server) auditCommandRefusal(r *http.Request, a Agent, commandID, action, machineID, runID, agentID, sessionID, reason string) {
	if commandID == "" {
		return
	}
	s.auditChange(r, a, "coordination.command.rejected", &commandID, nil, map[string]any{"action": action,
		"machine_id": machineID, "run_id": runID, "agent_id": agentID, "session_id": sessionID, "status": "rejected"}, reason)
}

func (s *Server) remoteCommandStillAuthorized(r *http.Request, runner Agent, scope, machine string, payload remoteCommandPayload) (bool, string) {
	reject := func(reason string) (bool, string) { return false, reason }
	ownerAgentID, repoID, rawStatus, found, err := s.store.CommandRun(r.Context(), scope, machine, payload.SessionID)
	if err != nil || !found {
		return reject("target run is no longer present")
	}
	var target remoteRunCard
	if json.Unmarshal(rawStatus, &target) != nil || target.AgentID != payload.AgentID || ownerAgentID != payload.AgentID ||
		target.RunID != payload.RunID || target.SessionID != payload.SessionID || target.Generation != payload.Generation ||
		(target.AttemptID != "" && target.AttemptID != payload.AttemptID) ||
		((payload.Action == "approve" || payload.Action == "deny") && (target.RequestID != payload.RequestID || target.ActionDigest != payload.ActionDigest)) {
		return reject("target run identity changed before dispatch")
	}
	ownerID := target.OwnerID
	if ownerID == "" {
		identity, err := s.store.GetIdentity(r.Context(), target.AgentID)
		if err != nil || identity == nil || identity.UserID == nil {
			return reject("target owner is no longer available")
		}
		ownerID = identity.UserID.String()
	}
	senderID, err := uuid.Parse(payload.SenderID)
	if err != nil {
		return reject("command sender identity is invalid")
	}
	var team *domain.TeamScope
	role := ""
	if teamText, ok := strings.CutPrefix(scope, "team:"); ok {
		teamID, parseErr := uuid.Parse(teamText)
		if parseErr != nil {
			return reject("team identity is invalid")
		}
		// Re-read both memberships directly from Postgres. Ordinary auth cache
		// entries may outlive a revocation for up to its normal TTL.
		if runner.UserID == nil {
			return reject("machine runner has no current team member")
		}
		runnerRole, _, err := s.store.TeamAccess(r.Context(), teamID, *runner.UserID)
		if err != nil || runnerRole == "" {
			return reject("machine runner is no longer a team member")
		}
		var senderRole string
		var sharing domain.TeamScope
		senderRole, sharing, err = s.store.TeamAccess(r.Context(), teamID, senderID)
		if err != nil || senderRole == "" {
			return reject("command sender is no longer a team member")
		}
		team, role = &sharing, senderRole
	} else if userText, ok := strings.CutPrefix(scope, "user:"); !ok || userText != senderID.String() {
		return reject("command sender no longer owns this account scope")
	}
	projectID := target.ProjectID
	if projectID == "" {
		projectID = repoID
	}
	if !remoteActionAllowed(payload.Action, senderID.String(), ownerID, team, role, target, projectID) {
		return reject("role, project sharing, team opt-in or approval delegation changed before dispatch")
	}
	return true, ""
}

func remoteActionAllowed(action, userID, ownerID string, team *domain.TeamScope, role string, target remoteRunCard, projectID string) bool {
	ownRun := ownerID == userID
	inTeam := team != nil && role != ""
	permission := func(want string) bool { return slices.Contains(rolePermissions[role], want) }
	sharedProject := inTeam && projectID != "" && (team.Mode == "all" || team.AllProjects || slices.Contains(team.Projects, projectID))
	switch action {
	case "prompt":
		return ownRun && (!inTeam || permission(permCoordPromptOwn)) || !ownRun && permission(permCoordPromptManaged) && target.TeamControl && sharedProject
	case "stop":
		return ownRun && (!inTeam || permission(permCoordStopOwn)) || !ownRun && permission(permCoordStopManaged) && target.TeamControl && sharedProject
	case "approve", "deny":
		return ownRun && (!inTeam || permission(permCoordDecisionOwn)) || !ownRun && permission(permCoordDecisionDelegated) && sharedProject && slices.Contains(target.Delegates, userID)
	default:
		return false
	}
}

func commandExpiry(raw json.RawMessage) (time.Time, bool) {
	if len(raw) == 0 {
		return time.Time{}, false
	}
	var numeric json.Number
	if err := json.Unmarshal(raw, &numeric); err == nil {
		millis, err := numeric.Int64()
		if err == nil {
			return time.UnixMilli(millis), true
		}
	}
	var text string
	if json.Unmarshal(raw, &text) != nil {
		return time.Time{}, false
	}
	at, err := time.Parse(time.RFC3339, text)
	return at, err == nil
}

func canonicalJSON(value any) ([]byte, error) {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	canonical := bytes.TrimSuffix(out.Bytes(), []byte("\n"))
	canonical = bytes.ReplaceAll(canonical, []byte(`\u2028`), []byte("\u2028"))
	canonical = bytes.ReplaceAll(canonical, []byte(`\u2029`), []byte("\u2029"))
	return canonical, nil
}

func runnerBearerKey(r *http.Request) string {
	value := r.Header.Get("Authorization")
	key, ok := strings.CutPrefix(value, "Bearer ")
	if !ok || strings.TrimSpace(key) == "" {
		return ""
	}
	return key
}

func (a Agent) teamInScope() bool { return a.Team != nil && a.TeamRole != "" }
