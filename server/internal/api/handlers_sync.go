// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

const (
	maxSyncLeases = 5000
	maxSyncEvents = 200
)

// POST /coordination/sync replaces a machine's scoped presence snapshot and
// returns the other authorized project scopes that machine should observe.
func (s *Server) coordinationSync(w http.ResponseWriter, r *http.Request) {
	var req struct {
		MachineID   string                    `json:"machine_id"`
		Host        string                    `json:"host"`
		Changed     bool                      `json:"changed"`
		Reconnected bool                      `json:"reconnected"`
		ProjectIDs  []string                  `json:"project_ids"`
		Leases      []store.Presence          `json:"leases"`
		History     []store.Presence          `json:"history"`
		Events      []store.CoordinationEvent `json:"events"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	req.MachineID = store.NormalizeMachineID(req.MachineID)
	if req.MachineID == "" || len(req.MachineID) > 100 {
		httpError(w, http.StatusBadRequest, "machine_id is required (at most 100 characters)")
		return
	}
	if len(req.Leases) > maxSyncLeases || len(req.History) > 500 || len(req.Events) > maxSyncEvents || len(req.ProjectIDs) > 100 {
		httpError(w, http.StatusBadRequest, "at most 5000 leases, 500 history cards, 200 events and 100 project ids per sync")
		return
	}
	agent := agentFrom(r)
	if !s.coordWriteAllowed(w, agent) {
		return
	}
	teamScope := coordinationScope(agent)
	rowsByScope := map[string][]store.Presence{teamScope: {}}
	projectsByScope := map[string]store.CoordinationProject{}
	projectScopeIDs := map[string]bool{}
	deniedRepoIDs := map[string]bool{}
	failed := false

	resolve := func(repoID string) (string, *store.CoordinationProject, bool) {
		if strings.TrimSpace(repoID) == "" || agent.Team == nil {
			return teamScope, nil, true
		}
		project, found, err := s.store.CoordinationProject(r.Context(), agent.Team.ID, repoID)
		if err != nil {
			taskInternalError(w, "Failed to resolve coordination project", err)
			failed = true
			return "", nil, false
		}
		if !found {
			return teamScope, nil, true
		}
		allowed := agent.teamCan(permPolicyManage)
		if !allowed && agent.UserID != nil {
			allowed, err = s.store.CoordinationProjectMember(r.Context(), project, *agent.UserID)
			if err != nil {
				taskInternalError(w, "Failed to check coordination project access", err)
				failed = true
				return "", nil, false
			}
		}
		if !allowed || !agent.teamCan(permCoordView) {
			deniedRepoIDs[project.RepoID] = true
			return "", nil, false
		}
		scope := store.CoordinationProjectScope(project.TenantID, project.RepoID)
		projectsByScope[scope] = project
		projectScopeIDs[scope] = true
		if _, ok := rowsByScope[scope]; !ok {
			rowsByScope[scope] = []store.Presence{}
		}
		return scope, &project, true
	}

	for _, repoID := range req.ProjectIDs {
		if _, _, ok := resolve(repoID); !ok && failed {
			return
		}
	}
	for i := range req.Leases {
		item := &req.Leases[i]
		item.Status = withoutTrust(item.Status) // a relayed status can't prove a trust level
		if item.ParentSession == "" {
			var status struct {
				ParentSession string `json:"parent_session"`
			}
			_ = json.Unmarshal(item.Status, &status)
			item.ParentSession = status.ParentSession
		}
		item.Machine = req.MachineID
		scope, project, ok := resolve(item.RepoID)
		if !ok {
			if failed {
				return
			}
			continue
		}
		if project != nil {
			item.Resource = normalizeProjectResource(item.Resource, item.RepoID, item.RepoName, project)
			item.RepoID = project.RepoID
			item.RepoName = store.ProjectRepoName(project.CanonicalRepo)
		} else {
			item.Resource = store.NormalizeResourceForRepo(item.Resource, item.RepoID, item.RepoName)
			item.RepoID = store.NormalizeRepoID(item.RepoID)
		}
		rowsByScope[scope] = append(rowsByScope[scope], *item)
	}
	historyByScope := map[string][]store.Presence{}
	for i := range req.History {
		item := &req.History[i]
		item.Status = withoutTrust(item.Status)
		if item.ParentSession == "" {
			var status struct {
				ParentSession string `json:"parent_session"`
			}
			_ = json.Unmarshal(item.Status, &status)
			item.ParentSession = status.ParentSession
		}
		scope, project, ok := resolve(item.RepoID)
		if !ok {
			if failed {
				return
			}
			continue
		}
		if project != nil {
			item.Resource = normalizeProjectResource(item.Resource, item.RepoID, item.RepoName, project)
			item.RepoID = project.RepoID
			item.RepoName = store.ProjectRepoName(project.CanonicalRepo)
		} else {
			item.Resource = store.NormalizeResourceForRepo(item.Resource, item.RepoID, item.RepoName)
			item.RepoID = store.NormalizeRepoID(item.RepoID)
		}
		historyByScope[scope] = append(historyByScope[scope], *item)
	}
	eventsByScope := map[string][]store.CoordinationEvent{}
	knownEvents, skippedEvents := knownCoordinationEvents(req.Events)
	for i := range knownEvents {
		event := &knownEvents[i]
		scope, project, ok := resolve(event.RepoID)
		if !ok {
			if failed {
				return
			}
			continue
		}
		if project != nil {
			event.Resource = normalizeProjectResource(event.Resource, event.RepoID, "", project)
			event.RepoID = project.RepoID
		}
		eventsByScope[scope] = append(eventsByScope[scope], *event)
	}
	projectScopes := make([]string, 0, len(projectScopeIDs))
	for scope := range projectScopeIDs {
		projectScopes = append(projectScopes, scope)
	}

	lastSync := map[string]time.Time{}
	wasOffline := map[string]bool{}
	allScopes := append([]string{teamScope}, projectScopes...)
	for _, scope := range allScopes {
		last, found, err := s.store.LastPresenceSync(r.Context(), scope, req.MachineID)
		if err != nil {
			httpError(w, http.StatusInternalServerError, "Failed to read prior machine sync")
			return
		}
		lastSync[scope] = last
		wasOffline[scope] = req.Reconnected || !found || time.Since(last) > store.PresenceFresh
	}
	if err := s.store.ReplacePresenceInScopes(r.Context(), teamScope, req.MachineID, rowsByScope, projectScopes, agent.UserID); err != nil {
		slog.Error("sync presence", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to record this machine's claims")
		return
	}
	endedParents := []string{}
	for _, item := range req.History {
		var status struct {
			State string `json:"state"`
		}
		if json.Unmarshal(item.Status, &status) == nil && (status.State == "finished" || status.State == "stopped" || status.State == "crashed") {
			endedParents = append(endedParents, item.Session)
		}
	}
	for _, scope := range allScopes {
		expired, err := s.store.ExpireOrphanedHelpers(r.Context(), scope, endedParents)
		if err != nil {
			taskInternalError(w, "Failed to expire child agent presence", err)
			return
		}
		if len(expired) > 0 {
			historyByScope[scope] = append(historyByScope[scope], expired...)
		}
	}
	// Command queue runner identity stays bound to the organisation scope.
	if agent.KeyID != nil {
		if err := s.store.BindMachineRunner(r.Context(), teamScope, req.MachineID, agent.ID, *agent.KeyID); err != nil {
			if !errors.Is(err, store.ErrMachineRunnerBound) {
				slog.Error("bind machine runner", "err", err)
				httpError(w, http.StatusInternalServerError, "Failed to bind this machine's command runner")
				return
			}
		}
	}
	for scope, history := range historyByScope {
		if err := s.store.RecordAgentHistory(r.Context(), scope, agent.ID, history); err != nil {
			httpError(w, http.StatusInternalServerError, "Failed to record finished agent cards")
			return
		}
		for _, item := range history {
			s.pushIfStatus(scope, item.Resource, item.Status)
		}
	}
	for _, scope := range allScopes {
		peers, err := s.store.FreshPresence(r.Context(), scope, req.MachineID)
		if err != nil {
			httpError(w, http.StatusInternalServerError, "Failed to reconcile other machines")
			return
		}
		if !wasOffline[scope] {
			continue
		}
		for _, own := range rowsByScope[scope] {
			if own.RepoID == "" || strings.HasPrefix(own.Resource, "agents/") {
				continue
			}
			for _, peer := range peers {
				if peer.RepoID != own.RepoID || peer.Session == own.Session || !resourcesOverlap(own.Resource, peer.Resource) {
					continue
				}
				message := "Offline coordination conflict: " + own.Resource + " overlaps another session's work. Review both changes."
				if _, err := s.store.NotifyConflictPair(r.Context(), scope, agent.ID, own.Session, peer.Session, own.Resource, "sync", message); err == nil {
					s.changed(scope)
				}
			}
		}
	}
	for scope, events := range eventsByScope {
		if err := s.store.AddCoordinationEvents(r.Context(), scope, agent.ID, events); err != nil {
			httpError(w, http.StatusInternalServerError, "Failed to record events")
			return
		}
	}
	for scope, rows := range rowsByScope {
		for _, item := range rows {
			if strings.HasPrefix(item.Resource, "agents/") {
				if len(item.Status) == 0 {
					s.pushIfWaiting(scope, item.Resource, item.Intent)
				} else {
					s.pushIfStatus(scope, item.Resource, item.Status)
					go s.notifySymbolConflicts(scope, agent.ID, strings.TrimPrefix(item.Resource, "agents/"), item.Status)
				}
			}
		}
	}
	// Sync publishes presence and activity. Inbox intents and commands
	// use changed separately and must bypass the batch sync interval.
	for _, scope := range allScopes {
		if req.Changed || len(eventsByScope[scope]) > 0 {
			s.publishChange(scope, true)
		}
	}

	presence := []store.Presence{}
	intents := []map[string]any{}
	for _, scope := range allScopes {
		rows, err := s.store.FreshPresence(r.Context(), scope, req.MachineID)
		if err != nil {
			httpError(w, http.StatusInternalServerError, "Failed to read other machines")
			return
		}
		leases, scopeIntents, err := s.store.ActiveCoordination(r.Context(), scope, "")
		if err != nil {
			httpError(w, http.StatusInternalServerError, "Failed to read the board")
			return
		}
		project, isProject := projectsByScope[scope]
		for i := range rows {
			if isProject {
				rows[i].RepoID = project.RepoID
				if !project.ShareIntents {
					rows[i].Intent = ""
					rows[i].Status = lifecycleStatusJSON(rows[i].Status)
				}
			}
		}
		presence = append(presence, rows...)
		for _, lease := range leases {
			row := store.Presence{Machine: "cloud", Session: lease.HolderSession, Resource: lease.Resource, Intent: lease.Intent, RepoID: lease.RepoID, Since: lease.CreatedAt, UpdatedAt: lease.HeartbeatAt, Status: lease.Status}
			if isProject {
				row.RepoID = project.RepoID
				if !project.ShareIntents {
					row.Intent = ""
					row.Status = lifecycleStatusJSON(row.Status)
				}
			}
			presence = append(presence, row)
		}
		if scope == teamScope {
			for _, it := range scopeIntents {
				if strings.HasPrefix(it.Resource, "inbox/") {
					msg := map[string]any{"id": it.ID, "session_id": it.Session, "resource": it.Resource, "intent": it.Intent, "created_at": it.CreatedAt, "expires_at": it.ExpiresAt, "from_person": it.FromPerson}
					if it.ReceiptRequested && it.ReceivedAt == nil {
						msg["receipt_requested"] = true
					}
					if it.WarningPending {
						msg["warning_pending"] = true
					}
					intents = append(intents, msg)
				}
			}
		}
	}
	projectRepoIDs := make([]string, 0, len(projectsByScope))
	for _, project := range projectsByScope {
		projectRepoIDs = append(projectRepoIDs, project.RepoID)
	}
	denied := make([]string, 0, len(deniedRepoIDs))
	for repoID := range deniedRepoIDs {
		denied = append(denied, repoID)
	}
	sort.Strings(projectRepoIDs)
	sort.Strings(denied)
	commandsQueued, err := s.store.CommandsQueued(r.Context(), teamScope, req.MachineID)
	if err != nil {
		// The sync itself worked. The next one asks again.
		slog.Error("check queued commands", "err", err)
	}
	sessions := make([]string, 0, len(req.Leases))
	for _, lease := range req.Leases {
		sessions = append(sessions, lease.Session)
	}
	tasksReadyAt, err := s.store.TasksReadyAt(r.Context(), teamScope, strings.TrimSpace(req.Host), sessions)
	if err != nil {
		slog.Error("check ready tasks", "err", err)
	}
	writeRedactedJSON(w, http.StatusOK, map[string]any{"presence": presence, "intents": intents, "skipped_events": skippedEvents, "commands_queued": commandsQueued, "tasks_ready_at": tasksReadyAt,
		"project_repo_ids": projectRepoIDs, "denied_repo_ids": denied})
}

func lifecycleStatusJSON(raw []byte) []byte {
	if len(raw) == 0 {
		return nil
	}
	var status struct {
		V          any    `json:"v,omitempty"`
		State      string `json:"state,omitempty"`
		StateSince string `json:"state_since,omitempty"`
		EventAtMS  any    `json:"event_at_ms,omitempty"`
		Tool       string `json:"tool,omitempty"`
		Machine    string `json:"machine,omitempty"`
		Platform   string `json:"platform,omitempty"`
		Hook       string `json:"hook,omitempty"`
	}
	if err := json.Unmarshal(raw, &status); err != nil {
		return nil
	}
	out, err := json.Marshal(status)
	if err != nil {
		return nil
	}
	return out
}

func resourcesOverlap(a, b string) bool {
	return store.ResourcesOverlap(a, b)
}
