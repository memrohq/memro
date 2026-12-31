// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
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
	var sk struct {
		skill
		Topics []string `json:"topics"`
	}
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
	topics, err := memoryTopics(sk.Topics)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	growth := 1
	mine, err := s.store.ListSkills(r.Context(), a.ID, a.TenantID, nil, maxSkills, nil)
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
		if mine[i].TeamID == nil {
			growth = 0
		}
		if old == sk.skill && slices.Equal(mine[i].Topics, topics) {
			writeJSON(w, http.StatusOK, mine[i])
			return
		}
		// An older shared copy may match a requested revert. Only the latest
		// version determines whether this request changes anything.
		break
	}
	meta, err := json.Marshal(map[string]any{"source": domain.SkillSource, "skill": sk.skill})
	if err != nil {
		httpError(w, http.StatusInternalServerError, "Failed to store skill")
		return
	}

	content := "Skill " + sk.Name + ": " + sk.Description
	m := &domain.Memory{
		ID: uuid.New(), AgentID: a.ID, TenantID: a.TenantID, Content: content,
		MemoryType: domain.Procedural, Visibility: domain.Private, Topics: topics,
		Confidence: 1, EntityTags: extract.Entities(content), RelationshipTypes: []string{}, Metadata: meta,
	}
	if !s.prepareMemoryGrowth(w, r, a, m, growth) {
		return
	}
	// Not saveMemory: a new version with the same description is no duplicate.
	if err := s.store.SaveSkill(r.Context(), m, sk.Name, maxSkills, growth == 0); errors.Is(err, store.ErrSkillChanged) {
		httpError(w, http.StatusConflict, "Skill changed while saving. Retry the upload.")
		return
	} else if errors.Is(err, store.ErrSkillLimit) {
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
	const pageSize = 50
	var before *store.SkillCursor
	if cursor := r.URL.Query().Get("cursor"); cursor != "" {
		date, key, _ := strings.Cut(cursor, "_")
		at, err := time.Parse(time.RFC3339Nano, date)
		id, idErr := uuid.Parse(key)
		if err != nil || idErr != nil {
			httpError(w, http.StatusBadRequest, "Invalid skill cursor")
			return
		}
		before = &store.SkillCursor{CreatedAt: at, ID: id}
	}
	mems, err := s.store.ListSkills(r.Context(), a.ID, a.TenantID, a.readTeam(), pageSize+1, before)
	if err != nil {
		slog.Error("list skills", "err", err)
		httpError(w, http.StatusInternalServerError, "Failed to retrieve skills")
		return
	}
	type row struct {
		ID     uuid.UUID  `json:"id"`
		TeamID *uuid.UUID `json:"team_id,omitempty"`
		Mine   bool       `json:"mine"`
		Owner  string     `json:"owner,omitempty"`
		Topics []string   `json:"topics,omitempty"`
		skill
	}
	next := ""
	if len(mems) > pageSize {
		mems = mems[:pageSize]
		last := mems[pageSize-1]
		next = last.CreatedAt.UTC().Format(time.RFC3339Nano) + "_" + last.ID.String()
	}
	out := []row{}
	for i := range mems {
		if sk := skillOf(&mems[i]); skillName.MatchString(sk.Name) {
			m := &mems[i]
			item := row{ID: m.ID, TeamID: m.TeamID, Mine: m.AgentID == a.ID && m.TenantID == a.TenantID, Topics: m.Topics, skill: sk}
			if item.Mine {
				// Stable across versions, never attached to a teammate's copy.
				item.Owner = uuid.NewSHA1(a.TenantID, []byte("skills/"+a.ID)).String()
			}
			out = append(out, item)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"skills": out, "next_cursor": next})
}
