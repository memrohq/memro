// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package domain

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
)

var decisionWord = regexp.MustCompile(`\b(decision|decided|chose|chosen|selected|adopted)\b`)
var reasonWord = regexp.MustCompile(`\b(because|reason|so[^a-z]+that)\b`)
var correctionPrefix = regexp.MustCompile(`^(replaces|supersedes) [0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:\s+\S`)

// SetImportance classifies a new write only. Never reclassify legacy rows on read.
func (m *Memory) SetImportance(explicit *int, replacement bool) error {
	var meta struct {
		Source     string `json:"source"`
		Importance *int   `json:"importance"`
	}
	if len(m.Metadata) > 0 {
		_ = json.Unmarshal(m.Metadata, &meta)
	}
	// Published MCP SDKs pass the override in metadata. Replacement requests
	// inherit old metadata, not the old caller's override.
	if explicit == nil && !replacement {
		explicit = meta.Importance
	}
	text := strings.ToLower(strings.TrimSpace(m.Content))
	decision := decisionWord.MatchString(text)
	switch {
	case explicit != nil:
		if *explicit < 1 || *explicit > 3 {
			return errors.New("importance must be 1, 2 or 3")
		}
		m.Importance, m.ImportanceReason = *explicit, "explicit"
	case replacement || correctionPrefix.MatchString(text):
		m.Importance, m.ImportanceReason = 3, "correction"
	case m.MemoryType == "profile":
		m.Importance, m.ImportanceReason = 3, "profile"
	case m.Source == ".memro/rules.md" || m.SavedBy == ".memro/rules.md" || meta.Source == ".memro/rules.md":
		m.Importance, m.ImportanceReason = 3, "project rule"
	case decision && reasonWord.MatchString(text):
		m.Importance, m.ImportanceReason = 3, "decision with reason"
	case decision:
		m.Importance, m.ImportanceReason = 2, "decision"
	case m.MemoryType == "episodic":
		m.Importance, m.ImportanceReason = 1, "event"
	default:
		m.Importance, m.ImportanceReason = 2, "fact or procedure"
	}
	return nil
}
