// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"bufio"
	"fmt"
	"path"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

type codeownersImportRequest struct {
	Source      string `json:"source"`
	Content     string `json:"content"`
	PreviewHash string `json:"preview_hash,omitempty"`
}

type codeownersMappedRule struct {
	Line        int       `json:"line"`
	Pattern     string    `json:"pattern"`
	PathPrefix  string    `json:"path_prefix"`
	OwnerUserID uuid.UUID `json:"owner_user_id"`
}

type codeownersImportIssue struct {
	Line    int    `json:"line"`
	Pattern string `json:"pattern"`
	Owner   string `json:"owner,omitempty"`
	Reason  string `json:"reason"`
}

type codeownersImportPreview struct {
	Source      string                  `json:"source"`
	Mapped      []codeownersMappedRule  `json:"mapped"`
	Unmapped    []codeownersImportIssue `json:"unmapped"`
	Unsupported []codeownersImportIssue `json:"unsupported"`
	PreviewHash string                  `json:"preview_hash"`
}

func codeownersPathPrefix(pattern string, project store.CoordinationProject) (string, bool) {
	pattern = strings.TrimSpace(pattern)
	if !strings.HasPrefix(pattern, "/") || strings.ContainsAny(pattern, "*?![]\\") {
		return "", false
	}
	pattern = strings.TrimPrefix(pattern, "/")
	pattern = strings.TrimSuffix(pattern, "/")
	clean := path.Clean(pattern)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "./") || path.IsAbs(clean) {
		return "", false
	}
	return coordinationOwnershipPath(store.ProjectRepoName(project.CanonicalRepo)+"/"+clean, project)
}

func codeownersOwnerKey(owner string) (string, bool) {
	owner = strings.TrimSpace(owner)
	if strings.HasPrefix(owner, "@") {
		login := strings.TrimPrefix(strings.ToLower(owner), "@")
		if login == "" || strings.Contains(login, "/") {
			return "", false
		}
		return "handle:" + login, true
	}
	if strings.Count(owner, "@") != 1 || strings.HasPrefix(owner, "@") || strings.HasSuffix(owner, "@") {
		return "", false
	}
	return "email:" + strings.ToLower(owner), true
}

// maxCodeownersRules bounds one import preview.
const maxCodeownersRules = 5000

func previewCodeowners(content, source string, project store.CoordinationProject, ownerMap map[string][]uuid.UUID) codeownersImportPreview {
	preview := codeownersImportPreview{Source: source, Mapped: []codeownersMappedRule{}, Unmapped: []codeownersImportIssue{}, Unsupported: []codeownersImportIssue{}}
	type parsedRule struct {
		line    int
		pattern string
		prefix  string
		owners  []string
	}
	parsed := []parsedRule{}
	scanner := bufio.NewScanner(strings.NewReader(content))
	scanner.Buffer(make([]byte, 4096), 1024*1024)
	for line := 1; scanner.Scan(); line++ {
		raw := strings.TrimSpace(scanner.Text())
		if raw == "" || strings.HasPrefix(raw, "#") {
			continue
		}
		fields := strings.Fields(raw)
		pattern := fields[0]
		prefix, valid := codeownersPathPrefix(pattern, project)
		if valid && len(prefix) > 1024 {
			preview.Unsupported = append(preview.Unsupported, codeownersImportIssue{Line: line, Pattern: pattern, Reason: "path is longer than 1024 characters"})
			continue
		}
		if !valid {
			preview.Unsupported = append(preview.Unsupported, codeownersImportIssue{Line: line, Pattern: pattern, Reason: "pattern is not a supported literal path or directory prefix"})
			continue
		}
		if len(fields) < 2 {
			preview.Unsupported = append(preview.Unsupported, codeownersImportIssue{Line: line, Pattern: pattern, Reason: "rule has no owner"})
			continue
		}
		if len(parsed) == maxCodeownersRules {
			preview.Unsupported = append(preview.Unsupported, codeownersImportIssue{Line: line, Pattern: pattern, Reason: fmt.Sprintf("more than %d rules; the rest are not imported", maxCodeownersRules)})
			break
		}
		parsed = append(parsed, parsedRule{line: line, pattern: pattern, prefix: prefix, owners: fields[1:]})
	}
	if err := scanner.Err(); err != nil {
		preview.Unsupported = append(preview.Unsupported, codeownersImportIssue{Reason: fmt.Sprintf("could not read file: %v", err)})
	}

	// GitHub uses the last rule for a path. Resolve only the last rule at each
	// exact prefix, then omit earlier narrow prefixes covered by a later parent
	// rule because Memro would otherwise give the narrow prefix precedence.
	lastAtPrefix := map[string]parsedRule{}
	for _, rule := range parsed {
		lastAtPrefix[rule.prefix] = rule
	}
	byPrefix := map[string]codeownersMappedRule{}
	for _, rule := range parsed {
		if lastAtPrefix[rule.prefix].line != rule.line {
			continue
		}
		matched := map[uuid.UUID]bool{}
		for _, owner := range rule.owners {
			key, valid := codeownersOwnerKey(owner)
			if !valid {
				preview.Unmapped = append(preview.Unmapped, codeownersImportIssue{Line: rule.line, Pattern: rule.pattern, Owner: owner, Reason: "owner is not a supported GitHub handle or email"})
				continue
			}
			ids := ownerMap[key]
			if len(ids) == 0 {
				preview.Unmapped = append(preview.Unmapped, codeownersImportIssue{Line: rule.line, Pattern: rule.pattern, Owner: owner, Reason: "owner does not match a project-access member"})
				continue
			}
			for _, id := range ids {
				matched[id] = true
			}
		}
		if len(matched) == 0 {
			continue
		}
		if len(matched) > 1 {
			preview.Unsupported = append(preview.Unsupported, codeownersImportIssue{Line: rule.line, Pattern: rule.pattern, Reason: "one path prefix can have only one owner"})
			continue
		}
		var ownerID uuid.UUID
		for id := range matched {
			ownerID = id
		}
		byPrefix[rule.prefix] = codeownersMappedRule{Line: rule.line, Pattern: rule.pattern, PathPrefix: rule.prefix, OwnerUserID: ownerID}
	}
	// A rule is shadowed by a later rule on one of its parent folders: look each
	// parent up instead of comparing every pair of rules.
	lastLine := map[string]int{}
	for _, rule := range parsed {
		lastLine[rule.prefix] = max(lastLine[rule.prefix], rule.line)
	}
	for prefix, rule := range byPrefix {
		for parent := prefix; strings.Contains(parent, "/"); {
			parent = parent[:strings.LastIndex(parent, "/")]
			if later := lastLine[parent]; later > rule.Line {
				preview.Unsupported = append(preview.Unsupported, codeownersImportIssue{Line: rule.Line, Pattern: rule.Pattern, Reason: "shadowed by later broader rule on line " + fmt.Sprint(later)})
				delete(byPrefix, prefix)
				break
			}
		}
	}
	for _, rule := range byPrefix {
		preview.Mapped = append(preview.Mapped, rule)
	}
	slices.SortFunc(preview.Mapped, func(a, b codeownersMappedRule) int { return strings.Compare(a.PathPrefix, b.PathPrefix) })
	return preview
}
