// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/extract"
	"github.com/memrohq/memro/server/internal/store"
)

const (
	maxSkillFile = 100_000 // characters, what Hermes allows a SKILL.md
	maxSkills    = 500
)

var skillName = regexp.MustCompile(`^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9_-])?$`)
var reservedSkillName = regexp.MustCompile(`^(con|prn|aux|nul|com[0-9]|lpt[0-9])([.]|$)`)

type skill struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	File        string `json:"file"` // the SKILL.md text; scripts are never stored
	From        string `json:"from"` // the tool it was written in
}

// PUT /skills/{name} saves a skill, replacing the person's own earlier version.
// A version already shared with a team stays as it was shared.
func (s *Server) saveSkill(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	var sk skill
	if err := decodeJSON(body(r), &sk); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	sk.Name = r.PathValue("name")
	sk.Description = strings.Join(strings.Fields(sk.Description), " ")
	if !skillName.MatchString(sk.Name) || reservedSkillName.MatchString(sk.Name) || strings.Contains(sk.Name, "..") {
		httpError(w, http.StatusBadRequest, "A skill name is up to 64 lower-case letters, digits, dots, dashes and underscores")
		return
	}
	if sk.Description == "" || utf8.RuneCountInString(sk.Description) > 1024 || utf8.RuneCountInString(sk.From) > 40 {
		httpError(w, http.StatusBadRequest, "description is required and must be at most 1,024 characters")
		return
	}
	if strings.TrimSpace(sk.File) == "" || utf8.RuneCountInString(sk.File) > maxSkillFile {
		httpError(w, http.StatusBadRequest, "file is required and must be at most 100,000 characters")
		return
	}
	if redactSecretText(sk.File) != sk.File || redactSecretText(sk.Description) != sk.Description || redactSecretText(sk.From) != sk.From {
		httpError(w, http.StatusUnprocessableEntity, "This skill looks like it contains a secret, so it was not saved")
		return
	}
	mine, err := s.store.ListSkills(r.Context(), a.ID, a.TenantID, nil, maxSkills)
	if err != nil {
		slog.Error("list skills", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to retrieve skills")
		return
	}
	for i := range mine {
		old := skillOf(&mine[i])
		if old.Name != sk.Name {
			continue
		}
		if old == sk {
			writeJSON(w, http.StatusOK, mine[i])
			return
		}
		// An older shared copy may match a requested revert. Only the latest
		// version determines whether this request changes anything.
		break
	}
	meta, err := json.Marshal(map[string]any{"source": domain.SkillSource, "skill": sk})
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to store skill")
		return
	}
	now := time.Now().UTC()
	content := "Skill " + sk.Name + ": " + sk.Description
	m := &domain.Memory{
		ID: uuid.New(), AgentID: a.ID, TenantID: a.TenantID, Content: content,
		MemoryType: domain.Procedural, Visibility: domain.Private, CreatedAt: now, DocumentDate: now, LastAccessedAt: now,
		Confidence: 1, EntityTags: extract.Entities(content), RelationshipTypes: []string{}, Metadata: meta,
	}
	if !s.prepareMemory(w, r, a, m) {
		return
	}
	// Not saveMemory: a new version with the same description is no duplicate.
	if err := s.store.SaveSkill(r.Context(), m, sk.Name, maxSkills); errors.Is(err, store.ErrSkillLimit) {
		httpError(w, http.StatusConflict, "You have 500 skills saved. Delete one first.")
		return
	} else if err != nil {
		slog.Error("store skill", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to store skill")
		return
	}
	s.afterMemoryCreated(r, a, m, "memory.create")
	writeJSON(w, http.StatusOK, m)
}

func skillOf(m *domain.Memory) skill {
	var meta struct {
		Skill skill `json:"skill"`
	}
	_ = json.Unmarshal(m.Metadata, &meta)
	return meta.Skill
}

// GET /skills lists the caller's skills, and with a team key the ones a
// person shared with the team, newest first.
func (s *Server) listSkills(w http.ResponseWriter, r *http.Request) {
	a := agentFrom(r)
	mems, err := s.store.ListSkills(r.Context(), a.ID, a.TenantID, a.readTeam(), maxSkills)
	if err != nil {
		slog.Error("list skills", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to retrieve skills")
		return
	}
	type row struct {
		ID     uuid.UUID  `json:"id"`
		TeamID *uuid.UUID `json:"team_id,omitempty"`
		Mine   bool       `json:"mine"`
		skill
	}
	out := []row{}
	for i := range mems {
		if sk := skillOf(&mems[i]); skillName.MatchString(sk.Name) {
			out = append(out, row{mems[i].ID, mems[i].TeamID, mems[i].AgentID == a.ID, sk})
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"skills": out})
}
