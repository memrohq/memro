// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"strings"

	"github.com/google/uuid"
)

// ProjectBackfill reports what the ADR 0044 step 8 backfill assigned.
type ProjectBackfill struct {
	DryRun       bool                    `json:"dry_run"`
	FromSource   int                     `json:"from_source"` // GitHub connector memories, by their repo
	FromText     int                     `json:"from_text"`   // text naming exactly one of the owner's projects
	Ambiguous    int                     `json:"ambiguous"`   // naming two or more projects: left global
	EdgesDropped int                     `json:"edges_dropped"`
	Samples      []ProjectBackfillSample `json:"samples"`
}

type ProjectBackfillSample struct {
	MemoryID  string `json:"memory_id"`
	ProjectID string `json:"project_id"`
	Rule      string `json:"rule"`
	Excerpt   string `json:"excerpt"`
}

var githubRepoURL = regexp.MustCompile(`^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/`)

// githubProjectID is the CLI's repoIdentity for a GitHub repo: the SHA-256 of
// "github.com/<owner>/<repo>", lower-cased.
func githubProjectID(fullName string) string {
	sum := sha256.Sum256([]byte("github.com/" + strings.ToLower(strings.TrimSuffix(fullName, ".git"))))
	return hex.EncodeToString(sum[:])
}

// BackfillMemoryProjects gives existing global memories a project only when
// that is certain (ADR 0044 step 8): a GitHub connector memory takes its repo's
// project, and a memory whose text names exactly one of its owner's projects
// takes that one. Profile and team memories stay as they are, nothing is
// guessed, and `updates` links that end up crossing two projects are dropped.
// A dry run reports the same numbers and writes nothing.
func (s *Store) BackfillMemoryProjects(ctx context.Context, dryRun bool) (ProjectBackfill, error) {
	out := ProjectBackfill{DryRun: dryRun, Samples: []ProjectBackfillSample{}}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)

	type candidate struct {
		id, content, url string
		user             *uuid.UUID
	}
	rows, err := tx.Query(ctx, `SELECT m.id::text, m.content, COALESCE(m.metadata->>'url', ''), a.user_id
		FROM memories m JOIN agent_identities a ON a.id = m.agent_id
		WHERE m.project_id IS NULL AND m.team_id IS NULL AND m.memory_type <> 'profile'`)
	if err != nil {
		return out, err
	}
	var cands []candidate
	for rows.Next() {
		var c candidate
		if err := rows.Scan(&c.id, &c.content, &c.url, &c.user); err != nil {
			rows.Close()
			return out, err
		}
		cands = append(cands, c)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return out, err
	}

	// Each person's known projects, by repo name and alias names.
	type project struct {
		id    string
		names []*regexp.Regexp
	}
	known := map[uuid.UUID][]project{}
	projectsOf := func(user uuid.UUID) ([]project, error) {
		if p, ok := known[user]; ok {
			return p, nil
		}
		rows, err := tx.Query(ctx, `SELECT DISTINCT p.repo_id, p.canonical_repo, p.aliases FROM coordination_projects p
			LEFT JOIN coordination_project_members pm ON pm.tenant_id = p.tenant_id AND pm.repo_id = p.repo_id
			WHERE p.owner_user_id = $1 OR pm.user_id = $1`, user)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		var list []project
		for rows.Next() {
			var id, canonical string
			var aliases []string
			if err := rows.Scan(&id, &canonical, &aliases); err != nil {
				return nil, err
			}
			p := project{id: id}
			seen := map[string]bool{}
			for _, raw := range append([]string{canonical}, aliases...) {
				name := strings.ToLower(ProjectRepoName(raw))
				if len(name) < 3 || seen[name] {
					continue // too short to name a project unambiguously
				}
				seen[name] = true
				p.names = append(p.names, regexp.MustCompile(`(?i)(^|[^a-z0-9_.-])`+regexp.QuoteMeta(name)+`($|[^a-z0-9_-])`))
			}
			list = append(list, p)
		}
		known[user] = list
		return list, rows.Err()
	}

	assign := func(c candidate, projectID, rule string) error {
		if _, err := tx.Exec(ctx, `UPDATE memories SET project_id = $2 WHERE id = $1::uuid AND project_id IS NULL`, c.id, projectID); err != nil {
			return err
		}
		if len(out.Samples) < 20 {
			excerpt := []rune(strings.Join(strings.Fields(c.content), " "))
			if len(excerpt) > 120 {
				excerpt = append(excerpt[:119], '…')
			}
			out.Samples = append(out.Samples, ProjectBackfillSample{MemoryID: c.id, ProjectID: projectID, Rule: rule, Excerpt: string(excerpt)})
		}
		return nil
	}
	for _, c := range cands {
		if m := githubRepoURL.FindStringSubmatch(c.url); m != nil {
			if err := assign(c, githubProjectID(m[1]), "source"); err != nil {
				return out, err
			}
			out.FromSource++
			continue
		}
		if c.user == nil {
			continue
		}
		list, err := projectsOf(*c.user)
		if err != nil {
			return out, err
		}
		var match []string
		for _, p := range list {
			for _, re := range p.names {
				if re.MatchString(c.content) {
					match = append(match, p.id)
					break
				}
			}
		}
		switch len(match) {
		case 0:
		case 1:
			if err := assign(c, match[0], "text"); err != nil {
				return out, err
			}
			out.FromText++
		default:
			out.Ambiguous++
		}
	}

	tag, err := tx.Exec(ctx, `DELETE FROM memory_relations r USING memories a, memories b
		WHERE r.relation_type = 'updates' AND a.id = r.source_memory_id AND b.id = r.target_memory_id
		AND a.project_id IS NOT NULL AND b.project_id IS NOT NULL AND a.project_id <> b.project_id`)
	if err != nil {
		return out, err
	}
	out.EdgesDropped = int(tag.RowsAffected())
	if dryRun {
		return out, nil // the deferred rollback discards every change
	}
	return out, tx.Commit(ctx)
}
