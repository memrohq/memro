package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// NormalizeScopedResource strips an owner segment from owner/repo/path when
// the repo is known in the caller's coordination scope.
func (s *Store) NormalizeScopedResource(ctx context.Context, scopeKey, raw string) (string, string, error) {
	resource := NormalizeResource(raw)
	if resource == "" || strings.Contains(resource, "://") {
		return resource, "", nil
	}
	parts := strings.Split(resource, "/")
	if len(parts) < 2 {
		return resource, "", nil
	}
	known := func(repo string) (bool, error) {
		var found bool
		err := s.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM coordination_tasks WHERE scope_key=$1 AND repo=$2)`, scopeKey, repo).Scan(&found)
		return found, err
	}
	if len(parts) >= 3 {
		if found, err := known(parts[1]); err != nil {
			return "", "", err
		} else if found {
			return NormalizeResource(parts[1] + "/" + strings.Join(parts[2:], "/")), parts[1], nil
		}
	}
	if found, err := known(parts[0]); err != nil {
		return "", "", err
	} else if found {
		return resource, parts[0], nil
	}
	return resource, "", nil
}

// LegacyResourceConflict recognizes an active owner-prefixed row that was
// stored before NormalizeScopedResource began writing the short repo path.
func (s *Store) LegacyResourceConflict(ctx context.Context, scopeKey, resource, repo, agentID, sessionID string) (*ClaimResult, error) {
	if repo == "" {
		return nil, nil
	}
	resource = NormalizeResource(resource)
	legacy := `split_part(resource, '/', 2) || '/' || regexp_replace(resource, '^[^/]+/[^/]+/', '')`
	var result ClaimResult
	var expires time.Time
	err := s.Pool.QueryRow(ctx, `SELECT holder_agent_id, holder_session, intent, expires_at, resource
		FROM coordination_leases
		WHERE scope_key=$1 AND released_at IS NULL AND expires_at>NOW()
		  AND split_part(resource, '/', 2)=$2
		  AND NOT (holder_agent_id=$3 AND holder_session=$4)
		  AND (`+legacy+`=$5 OR `+legacy+`=ANY($6::text[]) OR (`+legacy+` COLLATE "C">=$5 || '/' AND `+legacy+` COLLATE "C"<$5 || '0'))
		ORDER BY created_at LIMIT 1`, scopeKey, repo, agentID, sessionID, resource, containingFolders(resource)).
		Scan(&result.Holder, &result.HolderSession, &result.Intent, &expires, &result.HolderResource)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	result.Granted = false
	result.ExpiresAt = &expires
	return &result, nil
}
