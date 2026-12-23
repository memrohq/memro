package store

import (
	"context"
	"strings"
	"unicode"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/domain"
)

const nearDuplicateThreshold = 0.92

// FindDuplicateMemory returns an existing active memory in the same agent,
// tenant, project, type and visibility scope when the text is exact or nearly
// identical. Short text only deduplicates after exact normalization.
func (s *Store) FindDuplicateMemory(ctx context.Context, candidate *domain.Memory) (*domain.Memory, error) {
	if candidate.FileID != nil || candidate.AssetURL != nil {
		return nil, nil
	}
	text := normalizedMemoryText(candidate.Content)
	if len(text) == 0 {
		return nil, nil
	}
	topics := candidate.Topics
	if topics == nil {
		topics = []string{}
	}
	rows, err := s.Pool.Query(ctx, `SELECT id, content FROM memories
		WHERE agent_id=$1 AND tenant_id=$2 AND memory_type=$3 AND visibility=$4
		  AND project_id IS NOT DISTINCT FROM $5 AND team_id IS NOT DISTINCT FROM $6
		  AND COALESCE(topics, '{}')=$7::text[] AND COALESCE(is_atomic, false)=$8
		  AND file_id IS NULL AND asset_url IS NULL
		  AND (fact_status IS NULL OR fact_status <> 'superseded')
		  AND (valid_until IS NULL OR valid_until > NOW())
		ORDER BY created_at DESC`, candidate.AgentID, candidate.TenantID, candidate.MemoryType,
		candidate.Visibility, candidate.ProjectID, candidate.TeamID, topics, candidate.IsAtomic)
	if err != nil {
		return nil, err
	}
	var duplicateID uuid.UUID
	for rows.Next() {
		var id uuid.UUID
		var content string
		if err := rows.Scan(&id, &content); err != nil {
			rows.Close()
			return nil, err
		}
		if nearDuplicateMemoryText(text, normalizedMemoryText(content)) {
			duplicateID = id
			break
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, err
	}
	if duplicateID == uuid.Nil {
		return nil, nil
	}
	return s.GetMemory(ctx, duplicateID, candidate.AgentID, candidate.TenantID)
}

func normalizedMemoryText(text string) []rune {
	var b strings.Builder
	space := true
	for _, r := range strings.ToLower(text) {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			b.WriteRune(r)
			space = false
		} else if !space {
			b.WriteByte(' ')
			space = true
		}
	}
	return []rune(strings.TrimSpace(b.String()))
}

func nearDuplicateMemoryText(a, b []rune) bool {
	if string(a) == string(b) {
		return true
	}
	if len(a) < 40 || len(b) < 40 {
		return false
	}
	left, right := runeTrigrams(a), runeTrigrams(b)
	intersection := 0
	for item := range left {
		if _, ok := right[item]; ok {
			intersection++
		}
	}
	union := len(left) + len(right) - intersection
	return union > 0 && float64(intersection)/float64(union) >= nearDuplicateThreshold
}

func runeTrigrams(text []rune) map[string]struct{} {
	grams := make(map[string]struct{}, len(text)-2)
	for i := 0; i+3 <= len(text); i++ {
		grams[string(text[i:i+3])] = struct{}{}
	}
	return grams
}
