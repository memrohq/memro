package api

import (
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

const (
	maxSyncLeases = 5000
	maxSyncEvents = 200
)

// POST /coordination/sync: a machine's local coordinator (ADR 0038) reports
// everything it holds and its conflict events in one batch, every few seconds
// instead of per edit, and gets back what other machines hold (advisory) and
// messages for its agents.
func (s *Server) coordinationSync(w http.ResponseWriter, r *http.Request) {
	var req struct {
		MachineID   string                    `json:"machine_id"`
		Changed     bool                      `json:"changed"`
		Reconnected bool                      `json:"reconnected"`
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
	if len(req.Leases) > maxSyncLeases || len(req.History) > 500 || len(req.Events) > maxSyncEvents {
		httpError(w, http.StatusBadRequest, "at most 5000 leases, 500 history cards, and 200 events per sync")
		return
	}
	for i := range req.Leases {
		req.Leases[i].Machine = req.MachineID
		req.Leases[i].Resource = store.NormalizeResourceForRepo(req.Leases[i].Resource, req.Leases[i].RepoID, req.Leases[i].RepoName)
		req.Leases[i].RepoID = store.NormalizeRepoID(req.Leases[i].RepoID)
	}
	for i := range req.History {
		req.History[i].Resource = store.NormalizeResourceForRepo(req.History[i].Resource, req.History[i].RepoID, req.History[i].RepoName)
		req.History[i].RepoID = store.NormalizeRepoID(req.History[i].RepoID)
	}
	agent := agentFrom(r)
	if !s.coordWriteAllowed(w, agent) {
		return
	}
	scopeKey := coordinationScope(agent)
	ctx := r.Context()
	lastSync, hasSynced, err := s.store.LastPresenceSync(ctx, scopeKey, req.MachineID)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read prior machine sync")
		return
	}
	wasOffline := req.Reconnected || !hasSynced || time.Since(lastSync) > store.PresenceFresh

	knownEvents, skippedEvents := knownCoordinationEvents(req.Events)
	req.Events = knownEvents
	if err := s.store.ReplacePresence(ctx, scopeKey, req.MachineID, req.Leases); err != nil {
		slog.Error("sync presence", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to record this machine's claims")
		return
	}
	if agent.KeyID != nil {
		if err := s.store.BindMachineRunner(ctx, scopeKey, req.MachineID, agent.ID, *agent.KeyID); err != nil {
			slog.Error("bind machine runner", "err", err)
			httpError(w, http.StatusInternalServerError, "Failed to bind this machine's command runner")
			return
		}
	}
	if len(req.History) > 0 {
		if err := s.store.RecordAgentHistory(ctx, scopeKey, agent.ID, req.History); err != nil {
			slog.Error("sync agent history", "err", err)
			httpError(w, http.StatusInternalServerError, "Failed to record finished agent cards")
			return
		}
		for _, item := range req.History {
			s.pushIfStatus(scopeKey, item.Resource, item.Status)
		}
	}
	// Reconcile claims that overlapped while either machine was offline. These
	// are advisory across checkouts, and NotifyConflictPair deduplicates races.
	peers, peerErr := s.store.FreshPresence(ctx, scopeKey, req.MachineID)
	if wasOffline && peerErr == nil {
		for _, own := range req.Leases {
			if own.RepoID == "" || strings.HasPrefix(own.Resource, "agents/") {
				continue
			}
			for _, peer := range peers {
				if peer.RepoID != own.RepoID || peer.Session == own.Session || !resourcesOverlap(own.Resource, peer.Resource) {
					continue
				}
				message := "Offline coordination conflict: " + own.Resource + " overlaps another session's work. Review both changes."
				if _, err := s.store.NotifyConflictPair(ctx, scopeKey, agent.ID, own.Session, peer.Session, own.Resource, "sync", message); err == nil {
					s.changed(scopeKey)
				}
			}
		}
	}
	if len(req.Events) > 0 {
		if err := s.store.AddCoordinationEvents(ctx, scopeKey, agent.ID, req.Events); err != nil {
			httpError(w, http.StatusInternalServerError, "Failed to record events")
			return
		}
	}
	for _, l := range req.Leases {
		if strings.HasPrefix(l.Resource, "agents/") {
			if len(l.Status) == 0 {
				s.pushIfWaiting(scopeKey, l.Resource, l.Intent)
			} else {
				s.pushIfStatus(scopeKey, l.Resource, l.Status)
			}
		}
	}
	if req.Changed || len(req.Events) > 0 {
		s.changed(scopeKey)
	}

	presence, err := s.store.FreshPresence(ctx, scopeKey, req.MachineID)
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read other machines")
		return
	}
	// Cloud leases (MCP tools, agents without a local coordinator) count as
	// another machine too.
	leases, intents, err := s.store.ActiveCoordination(ctx, scopeKey, "")
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to read the board")
		return
	}
	for _, l := range leases {
		presence = append(presence, store.Presence{Machine: "cloud", Session: l.HolderSession, Resource: l.Resource, Intent: l.Intent, Since: l.CreatedAt, UpdatedAt: l.HeartbeatAt, Status: l.Status})
	}
	inbox := []map[string]any{}
	for _, it := range intents {
		if strings.HasPrefix(it.Resource, "inbox/") {
			inbox = append(inbox, map[string]any{"id": it.ID, "session_id": it.Session, "resource": it.Resource, "intent": it.Intent, "created_at": it.CreatedAt, "expires_at": it.ExpiresAt, "from_person": it.FromPerson})
		}
	}
	writeRedactedJSON(w, http.StatusOK, map[string]any{"presence": presence, "intents": inbox, "skipped_events": skippedEvents})
}

func resourcesOverlap(a, b string) bool {
	return store.ResourcesOverlap(a, b)
}
