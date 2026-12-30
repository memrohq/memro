// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/extract"
	"github.com/memrohq/memro/server/internal/store"
)

// Working memory (ADR 0056): one record per task (its tsk_ ID) or per repo
// and branch ("<repo>@<branch>"), shared in the account's coordination scope
// like agent status. Lines are short, redacted like task text, and bounded.

const workingMemorySource = "working_memory"

var workingMemoryKey = regexp.MustCompile(`^(tsk_\w{1,64}|[\w.-]{1,100}@[\w./-]{1,200})$`)

var workingKinds = map[string]bool{"goal": true, "decision": true, "tried": true, "test": true, "step": true, "question": true}

func (s *Server) workingKey(w http.ResponseWriter, key string) bool {
	if !workingMemoryKey.MatchString(key) || strings.Contains(key, "..") {
		httpError(w, http.StatusBadRequest, `key must be a task ID or "<repo>@<branch>"`)
		return false
	}
	return true
}

// GET /coordination/working-memory?key=...
func (s *Server) workingMemoryGet(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	key := r.URL.Query().Get("key")
	if !s.workingKey(w, key) {
		return
	}
	wm, err := s.store.GetWorkingMemory(r.Context(), coordinationScope(a), key)
	if err != nil {
		serverError(w, err, "Failed to read working memory")
		return
	}
	if wm == nil {
		wm = &store.WorkingMemory{Key: key, Lines: []store.WorkingLine{}}
	}
	writeJSON(w, http.StatusOK, wm)
}

// POST /coordination/working-memory {"key","repo","lines":[{"kind","text"}]}
func (s *Server) workingMemoryAppend(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if !s.coordWriteAllowed(w, a) {
		return
	}
	var req struct {
		Key   string `json:"key"`
		Repo  string `json:"repo"`
		Lines []struct {
			Kind string `json:"kind"`
			Text string `json:"text"`
		} `json:"lines"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil || len(req.Lines) == 0 || len(req.Lines) > 10 || len(req.Repo) > 100 {
		httpError(w, http.StatusBadRequest, "1 to 10 lines are required")
		return
	}
	if !s.workingKey(w, req.Key) {
		return
	}
	session, now := coordinationSession(r, a, ""), time.Now().UTC()
	lines := make([]store.WorkingLine, 0, len(req.Lines))
	for _, l := range req.Lines {
		text := strings.TrimSpace(safeTaskText(l.Text))
		if !workingKinds[l.Kind] || text == "" {
			httpError(w, http.StatusBadRequest, "each line needs a kind (goal, decision, tried, test, step, question) and text")
			return
		}
		if len(text) > 300 {
			text = text[:300] + "…"
		}
		line := store.WorkingLine{Kind: l.Kind, Text: text, Session: session, At: now}
		if l.Kind == "decision" {
			line.AuthorType = authorType(a)
		}
		lines = append(lines, line)
	}
	wm, err := s.store.AppendWorkingMemory(r.Context(), coordinationScope(a), req.Key, req.Repo, lines)
	if err != nil {
		serverError(w, err, "Failed to save working memory")
		return
	}
	writeJSON(w, http.StatusOK, wm)
}

// POST /coordination/working-memory/finish {"key"}: the task is done; its
// record goes a few days later.
func (s *Server) workingMemoryFinish(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	if !s.coordWriteAllowed(w, a) {
		return
	}
	var req struct {
		Key       string  `json:"key"`
		ProjectID *string `json:"project_id"`
	}
	if err := decodeJSON(body(r), &req); err != nil || !s.workingKey(w, req.Key) {
		if err != nil {
			httpError(w, http.StatusBadRequest, "key is required")
		}
		return
	}
	project, err := projectParam(req.ProjectID)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	wm, err := s.store.FinishWorkingMemory(r.Context(), coordinationScope(a), req.Key)
	if err != nil {
		serverError(w, err, "Failed to finish working memory")
		return
	}
	if wm == nil {
		httpError(w, http.StatusNotFound, "No working memory for that key")
		return
	}
	// A finished task's decisions outlive it as project memories (ADR 0056);
	// the rest of the record expires. Every finish promotes, and decisions
	// already saved come back as duplicates, so a failed promotion (quota, a
	// database error) is retried by finishing again (Codex on #517).
	promoted := 0
	for _, l := range wm.Lines {
		if l.Kind != "decision" {
			continue
		}
		now := time.Now().UTC()
		id := uuid.New()
		if !strings.Contains(wm.Key, "@") {
			// A task can finish again from a different checkout or session.
			// Give each private decision a stable primary key. Branch records
			// reuse their keys across unrelated work, so keep random IDs there.
			identity, _ := json.Marshal([]string{"memro/task-decision/v1", a.ID, coordinationScope(a), wm.Key, l.Text})
			id = uuid.NewSHA1(a.TenantID, identity)
			// A retry of a committed decision must also work at the quota cap.
			existing, err := s.store.GetMemory(r.Context(), id, a.ID, a.TenantID)
			if err != nil {
				serverError(w, err, "Failed to check for a saved decision")
				return
			}
			if existing != nil {
				continue
			}
		}
		m := &domain.Memory{
			ID: id, AgentID: a.ID, TenantID: a.TenantID, Content: l.Text,
			MemoryType: domain.Semantic, Visibility: domain.Private, CreatedAt: now, DocumentDate: now, LastAccessedAt: now,
			Confidence: 1, EntityTags: extract.Entities(l.Text), RelationshipTypes: []string{},
		}
		// An older line has no authenticated author type. A session label
		// (including "dashboard") alone is never proof of a human decision.
		m.AuthorType = "agent"
		if l.AuthorType == "user" {
			m.AuthorType = "user"
		}
		m.Source = workingMemorySource
		m.SavedBy = safeOriginLabel(l.Session)
		m.Metadata, _ = json.Marshal(map[string]string{"source": m.Source, "key": req.Key, "session": m.SavedBy})
		if project != "" {
			m.ProjectID = &project
		}
		m.TeamID = a.teamFor(m)
		saved, ok := s.saveMemory(w, r, a, m, "memory.promote")
		if !ok {
			return
		}
		if !saved.Deduplicated {
			promoted++
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"key": wm.Key, "finished_at": wm.FinishedAt, "promoted": promoted})
}
