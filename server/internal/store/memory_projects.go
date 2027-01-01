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
// When applying, audit (if set) is called with the counts and its row is written
// in the same transaction, so an applied backfill always has its audit event.
func (s *Store) BackfillMemoryProjects(ctx context.Context, dryRun bool, audit func(ProjectBackfill) AuditRecord) (ProjectBackfill, error) {
	out := ProjectBackfill{DryRun: dryRun, Samples: []ProjectBackfillSample{}}
	ctx = systemMemoryScope(ctx, "operator memory project backfill")
	tx, err := s.RLS.Begin(ctx)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)

	type candidate struct {
		id, content, url string
		user             *uuid.UUID
		tenant           uuid.UUID
	}
	// url is only trusted from a memory the GitHub connector wrote: any caller
	// can put a GitHub link in a memory's metadata. Only the connector sets
	// source_item (<repo id>#<number> for GitHub), and it survives disconnecting
	// with "keep memories", which clears connection_id.
	rows, err := tx.Query(ctx, `SELECT m.id::text, m.content,
			CASE WHEN cc.provider = 'github' OR (m.connection_id IS NULL AND m.source_item ~ '^[0-9]+#[0-9]+$')
				THEN COALESCE(m.metadata->>'url', '') ELSE '' END, a.user_id, m.tenant_id
		FROM memories m JOIN agent_identities a ON a.id = m.agent_id
		LEFT JOIN connector_connections cc ON cc.id = m.connection_id
		WHERE m.project_id IS NULL AND m.team_id IS NULL AND m.memory_type <> 'profile'`)
	if err != nil {
		return out, err
	}
	var cands []candidate
	for rows.Next() {
		var c candidate
		if err := rows.Scan(&c.id, &c.content, &c.url, &c.user, &c.tenant); err != nil {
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
	known := map[[2]uuid.UUID][]project{}
	projectsOf := func(user, tenant uuid.UUID) ([]project, error) {
		key := [2]uuid.UUID{user, tenant}
		if p, ok := known[key]; ok {
			return p, nil
		}
		// Only the memory's own tenant: a project in another organisation must
		// never claim this one's memories. alias_names holds the names (aliases
		// holds repository identity hashes).
		rows, err := tx.Query(ctx, `SELECT DISTINCT p.repo_id, p.canonical_repo, p.alias_names FROM coordination_projects p
			LEFT JOIN coordination_project_members pm ON pm.tenant_id = p.tenant_id AND pm.repo_id = p.repo_id
			WHERE p.tenant_id = $2 AND (p.owner_user_id = $1 OR pm.user_id = $1)`, user, tenant)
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
				// A period ends the name only at the end of a sentence: "alpha." names
				// alpha, "alpha.backend" doesn't.
				p.names = append(p.names, regexp.MustCompile(`(?i)(^|[^a-z0-9_.-])`+regexp.QuoteMeta(name)+`($|[^a-z0-9_.-]|\.($|[^a-z0-9_-]))`))
			}
			list = append(list, p)
		}
		known[key] = list
		return list, rows.Err()
	}

	// assign reports false when the memory got a project meanwhile (a team
	// promotion, an overlapping run): only real changes are counted.
	assign := func(c candidate, projectID, rule string) (bool, error) {
		tag, err := tx.Exec(ctx, `UPDATE memories SET project_id = $2 WHERE id = $1::uuid AND project_id IS NULL`, c.id, projectID)
		if err != nil || tag.RowsAffected() == 0 {
			return false, err
		}
		if len(out.Samples) < 20 {
			excerpt := []rune(strings.Join(strings.Fields(c.content), " "))
			if len(excerpt) > 120 {
				excerpt = append(excerpt[:119], '…')
			}
			out.Samples = append(out.Samples, ProjectBackfillSample{MemoryID: c.id, ProjectID: projectID, Rule: rule, Excerpt: string(excerpt)})
		}
		return true, nil
	}
	for _, c := range cands {
		if m := githubRepoURL.FindStringSubmatch(c.url); m != nil {
			changed, err := assign(c, githubProjectID(m[1]), "source")
			if err != nil {
				return out, err
			}
			if changed {
				out.FromSource++
			}
			continue
		}
		if c.user == nil {
			continue
		}
		list, err := projectsOf(*c.user, c.tenant)
		if err != nil {
			return out, err
		}
		// Distinct project IDs: one repository registered in two teams is one project.
		match := map[string]bool{}
		for _, p := range list {
			for _, re := range p.names {
				if re.MatchString(c.content) {
					match[p.id] = true
					break
				}
			}
		}
		switch len(match) {
		case 0:
		case 1:
			var id string
			for id = range match {
			}
			changed, err := assign(c, id, "text")
			if err != nil {
				return out, err
			}
			if changed {
				out.FromText++
			}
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
	if audit != nil {
		if _, err := tx.Exec(ctx, auditInsert, audit(out).args()...); err != nil {
			return out, err // no audit row, no backfill
		}
	}
	return out, tx.Commit(ctx)
}
