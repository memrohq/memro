// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/memrohq/memro/server/internal/metrics"
)

var (
	ErrLeaseNotFound = errors.New("coordination lease not found, expired, or not owned by caller")
	// ErrLeaseHeldByOther means someone else (another agent, or another
	// session of the same agent) holds the resource.
	ErrLeaseHeldByOther = errors.New("resource is held by another agent or session")
)

const (
	DefaultLeaseTTL = 15 * time.Minute
	MaxLeaseTTL     = 2 * time.Hour
	MinLeaseTTL     = 1 * time.Second
	// LeaseHolderQuiet is how long a holder can go without a heartbeat before
	// a block on its lease counts as likely false in metrics.
	LeaseHolderQuiet = 5 * time.Minute
)

type Lease struct {
	ID             uuid.UUID       `json:"id"`
	ScopeKey       string          `json:"scope_key"`
	RepoID         string          `json:"repo_id,omitempty"`
	Resource       string          `json:"resource"`
	HolderAgentID  string          `json:"holder_agent_id"`
	HolderSession  string          `json:"holder_session"`
	Intent         string          `json:"intent"`
	CreatedAt      time.Time       `json:"created_at"`
	HeartbeatAt    time.Time       `json:"heartbeat_at"`
	ExpiresAt      time.Time       `json:"expires_at"`
	ReleasedAt     *time.Time      `json:"released_at,omitempty"`
	ReleaseStatus  *string         `json:"release_status,omitempty"`
	HandoffSummary *string         `json:"handoff_summary,omitempty"`
	HandoffTo      *string         `json:"handoff_to,omitempty"`
	Status         json.RawMessage `json:"status,omitempty"`
}

type Intent struct {
	ID        uuid.UUID `json:"id"`
	ScopeKey  string    `json:"scope_key"`
	RepoID    string    `json:"repo_id,omitempty"`
	Resource  string    `json:"resource"`
	AgentID   string    `json:"agent_id"`
	Session   string    `json:"session"`
	Intent    string    `json:"intent"`
	CreatedAt time.Time `json:"created_at"`
	ExpiresAt time.Time `json:"expires_at"`
	// FromPerson: sent by a person signed in (a session), not with an agent's key.
	FromPerson bool `json:"from_person"`
	// Mode is "shared" or "advisory" for a resource hold (ADR 0047), "" otherwise.
	Mode             string     `json:"mode,omitempty"`
	WarningPending   bool       `json:"warning_pending,omitempty"`
	ReceiptRequested bool       `json:"receipt_requested,omitempty"`
	ReceivedAt       *time.Time `json:"received_at,omitempty"`
}

type ClaimResult struct {
	Granted       bool       `json:"granted"`
	LeaseID       *uuid.UUID `json:"lease_id,omitempty"`
	ExpiresAt     *time.Time `json:"expires_at,omitempty"`
	Holder        string     `json:"holder,omitempty"`
	HolderSession string     `json:"holder_session,omitempty"`
	// HolderResource is the resource the holder claimed when it differs from
	// the one asked for: a folder containing it, or a path inside it.
	HolderResource string `json:"holder_resource,omitempty"`
	Intent         string `json:"intent,omitempty"`
	// HolderMode is "shared" when shared holds (ADR 0047) refused this exclusive claim.
	HolderMode     string `json:"holder_mode,omitempty"`
	HandoffSummary string `json:"handoff_summary,omitempty"`
	HandoffFrom    string `json:"handoff_from,omitempty"`
	// Ignored means a newer status was already recorded, so nothing changed.
	Ignored bool `json:"ignored,omitempty"`
	// Elsewhere is who holds it on other machines (advisory, ADR 0038).
	Elsewhere []Presence `json:"elsewhere,omitempty"`
}

type CheckResult struct {
	Decision    string         `json:"decision"` // "allow", "warn", "block"
	Reason      string         `json:"reason,omitempty"`
	Details     map[string]any `json:"details,omitempty"`
	Suggestions []string       `json:"suggestions,omitempty"`
}

// NormalizeResource trims whitespace and normalizes path separators.
// NormalizeResource trims r and, when it looks like a file path, cleans it
// ("./src//a.go" -> "src/a.go"). URLs and plain names are kept as given.
func NormalizeResource(r string) string {
	r = strings.TrimSpace(r)
	if r == "" || strings.Contains(r, "://") || (!strings.Contains(r, "/") && !strings.Contains(r, "\\")) {
		return r
	}
	r = strings.ReplaceAll(r, "\\", "/")
	if len(r) >= 2 && r[1] == ':' && ((r[0] >= 'A' && r[0] <= 'Z') || (r[0] >= 'a' && r[0] <= 'z')) {
		r = strings.ToLower(r[:1]) + r[1:]
	}
	return path.Clean(r)
}

// NormalizeMachineID and NormalizeRepoID make equivalent OS/URL spellings
// share one key while leaving opaque machine IDs intact.
func NormalizeMachineID(id string) string { return strings.ToLower(strings.TrimSpace(id)) }
func NormalizeRepoID(id string) string {
	id = strings.TrimSpace(id)
	lower := strings.ToLower(id)
	if len(lower) == 64 {
		if _, err := hex.DecodeString(lower); err == nil {
			return lower
		}
	}
	host, repoPath := repositoryLocation(id)
	if host == "" || repoPath == "" {
		return lower
	}
	repoPath = strings.Trim(repoPath, "/")
	repoPath = strings.TrimSuffix(strings.ToLower(repoPath), ".git")
	if len(strings.Split(repoPath, "/")) < 2 {
		return lower
	}
	identity := strings.ToLower(host) + "/" + repoPath
	sum := sha256.Sum256([]byte(identity))
	return hex.EncodeToString(sum[:])
}

func repositoryLocation(id string) (host, repoPath string) {
	if at := strings.LastIndex(id, "@"); at >= 0 {
		if colon := strings.Index(id[at+1:], ":"); colon >= 0 {
			host, repoPath = id[at+1:at+1+colon], id[at+2+colon:]
		}
	}
	if host == "" {
		if parsed, err := url.Parse(id); err == nil && parsed.Hostname() != "" {
			host, repoPath = parsed.Hostname(), parsed.EscapedPath()
		}
	}
	return host, repoPath
}

// NormalizeResourceForRepo stores file resources as <repo>/<path>. Repository
// URLs or an explicitly known repo name let us remove the owner component.
// Opaque hashes alone are ambiguous, so unknown names leave paths unchanged.
// Typed resources such as agents/ and inbox/ are left untouched.
func NormalizeResourceForRepo(resource, repoID string, repoNames ...string) string {
	resource = NormalizeResource(resource)
	if resource == "" || strings.HasPrefix(resource, "agents/") || strings.HasPrefix(resource, "inbox/") || strings.HasPrefix(resource, "plans/") {
		return resource
	}
	_, repoPath := repositoryLocation(strings.TrimSpace(repoID))
	repoPath = strings.TrimSuffix(strings.Trim(repoPath, "/"), ".git")
	repoName := path.Base(repoPath)
	if repoPath != "" {
		if len(resource) > len(repoPath) && strings.EqualFold(resource[:len(repoPath)], repoPath) && resource[len(repoPath)] == '/' {
			return NormalizeResource(repoName + resource[len(repoPath):])
		}
		if len(resource) > len(repoName) && strings.EqualFold(resource[:len(repoName)], repoName) && resource[len(repoName)] == '/' {
			return resource
		}
	}
	// Hashes cannot reveal a repository name. Only remove an owner prefix when
	// the caller or a stored presence row identifies the next segment as the
	// repo name; segment count alone confuses owner/repo/path with repo/deep/path.
	if isRepoHash(repoID) && len(repoNames) > 0 {
		repoName := strings.Trim(strings.TrimSpace(repoNames[0]), "/")
		if repoName != "" {
			if len(resource) > len(repoName) && strings.EqualFold(resource[:len(repoName)], repoName) && resource[len(repoName)] == '/' {
				return resource
			}
			parts := strings.Split(resource, "/")
			if len(parts) >= 3 && strings.EqualFold(parts[1], repoName) {
				return NormalizeResource(strings.Join(parts[1:], "/"))
			}
		}
	}
	return resource
}

// CoordinationRepoName resolves the canonical first path segment already
// associated with an opaque repo hash in this scope. Unknown hashes stay
// unresolved so callers can preserve canonical repo/path names.
func (s *Store) CoordinationRepoName(ctx context.Context, scopeKey, repoID string) (string, error) {
	if !isRepoHash(strings.TrimSpace(repoID)) {
		_, repoPath := repositoryLocation(strings.TrimSpace(repoID))
		return path.Base(strings.TrimSuffix(strings.Trim(repoPath, "/"), ".git")), nil
	}
	repoID = NormalizeRepoID(repoID)
	var resource string
	err := s.Pool.QueryRow(ctx, `SELECT resource FROM coordination_presence
		WHERE scope_key=$1 AND repo_id=$2 AND resource !~ '^(agents|inbox|plans)/'
		ORDER BY updated_at DESC LIMIT 1`, scopeKey, repoID).Scan(&resource)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return strings.Split(resource, "/")[0], nil
}

func isRepoHash(repoID string) bool {
	repoID = strings.TrimSpace(repoID)
	if len(repoID) != 64 {
		return false
	}
	_, err := hex.DecodeString(repoID)
	return err == nil
}

// ResourcesOverlap reports whether two normalized file resources refer to
// overlapping paths. URLs and typed resources only match exactly.
func ResourcesOverlap(a, b string) bool {
	a, b = NormalizeResource(a), NormalizeResource(b)
	if a == b {
		return true
	}
	if strings.Contains(a, "://") || strings.Contains(b, "://") || strings.HasPrefix(a, "agents/") || strings.HasPrefix(b, "agents/") {
		return false
	}
	return strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

// DefaultCoordinationSession is the session used when a caller names none.
const DefaultCoordinationSession = "default"

func sessionOrDefault(s string) string {
	return NormalizeCoordinationSession(s)
}

// NormalizeCoordinationSession keeps caller-supplied IDs stable while
// removing surrounding whitespace and supplying the legacy default only when
// no session was provided. Bare tool names remain valid for old MCP clients.
func NormalizeCoordinationSession(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return DefaultCoordinationSession
	}
	return s
}

// overlapsSQL matches leases and intents on resource $2 itself, a folder
// containing it ($5, from containingFolders), or a path inside it: a claim on
// "bench" covers "bench/run.py", and the reverse. URLs only ever match exactly.
// Each arm is an index lookup; paths inside $2 are the byte range
// [$2 + "/", $2 + "0"), since '0' follows '/'.
const overlapsSQL = `(resource = $2 OR resource = ANY($5::text[]) OR
	(position('://' in $2) = 0 AND resource COLLATE "C" >= $2 || '/' AND resource COLLATE "C" < $2 || '0' AND position('://' in resource) = 0))`

// containingFolders lists the folders overlapsSQL treats as containing r,
// outermost first: "a/b/c.go" -> ["a", "a/b"]. URLs have none.
func containingFolders(r string) []string {
	if strings.Contains(r, "://") {
		return nil
	}
	var folders []string
	for i := 1; i < len(r); i++ {
		if r[i] == '/' {
			folders = append(folders, r[:i])
		}
	}
	return folders
}

// CoordinationScopeKey derives the isolation scope:
// 1. Tenant/Space UUID when TenantID != uuid.Nil
// 2. Owning User UUID when UserID != nil
// 3. Otherwise Agent ID (for unclaimed self-signed-up agents)
func CoordinationScopeKey(tenantID uuid.UUID, userID *uuid.UUID, agentID string) string {
	if tenantID != uuid.Nil {
		return "tenant:" + tenantID.String()
	}
	if userID != nil && *userID != uuid.Nil {
		return "user:" + userID.String()
	}
	return "agent:" + agentID
}

func clampTTL(ttl time.Duration) time.Duration {
	if ttl <= 0 {
		return DefaultLeaseTTL
	}
	if ttl < MinLeaseTTL {
		return MinLeaseTTL
	}
	if ttl > MaxLeaseTTL {
		return MaxLeaseTTL
	}
	return ttl
}

// queueLeaseLocks serializes overlapping paths. Every writer takes the
// shared ancestor locks from the root down, then the exclusive leaf lock,
// before locking rows. Keep these as the first two commands in claimLease.
func queueLeaseLocks(b *pgx.Batch, scopeKey, resource string, folders []string) {
	b.Queue(`SELECT count(pg_advisory_xact_lock_shared(hashtextextended('coordination:' || $1 || ':' || f, 0))) FROM unnest($2::text[]) AS f`, scopeKey, folders)
	b.Queue(`SELECT pg_advisory_xact_lock(hashtextextended('coordination:' || $1 || ':' || $2, 0))`, scopeKey, resource)
}

// ClaimLease attempts to atomically acquire or extend a lease.
func (s *Store) ClaimLease(ctx context.Context, scopeKey, resource, agentID, sessionID, intent string, ttl time.Duration, repoIDs ...string) (*ClaimResult, error) {
	return s.claimLease(ctx, scopeKey, resource, agentID, sessionID, intent, nil, ttl, nil, repoIDs...)
}

func (s *Store) ClaimLeaseForUser(ctx context.Context, scopeKey, resource, agentID, sessionID, intent string, ttl time.Duration, userID *uuid.UUID, repoIDs ...string) (*ClaimResult, error) {
	return s.claimLease(ctx, scopeKey, resource, agentID, sessionID, intent, nil, ttl, userID, repoIDs...)
}

// ClaimAgentStatus claims an agent's card and stores its v1 status in the same
// transaction. A status older than the recorded one changes nothing: hooks are
// separate processes, so a tool's "working" can arrive after the turn ended.
func (s *Store) ClaimAgentStatus(ctx context.Context, scopeKey, resource, agentID, sessionID, intent string, status json.RawMessage, ttl time.Duration, userID *uuid.UUID, repoIDs ...string) (*ClaimResult, error) {
	return s.claimLease(ctx, scopeKey, resource, agentID, sessionID, intent, status, ttl, userID, repoIDs...)
}

func (s *Store) claimLease(ctx context.Context, scopeKey, resource, agentID, sessionID, intent string, status json.RawMessage, ttl time.Duration, userID *uuid.UUID, repoIDs ...string) (*ClaimResult, error) {
	repoID := ""
	if len(repoIDs) > 0 {
		repoID = NormalizeRepoID(repoIDs[0])
	}
	resource = NormalizeResource(resource)
	if resource == "" {
		return nil, fmt.Errorf("resource is required")
	}
	ttl = clampTTL(ttl)
	sessionID = sessionOrDefault(sessionID)
	folders := containingFolders(resource)
	var newStatus *string // nil keeps the recorded status
	if len(status) > 0 {
		text := string(status)
		newStatus = &text
	}

	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	// The locks and every read a claim needs go in one round trip (pgx
	// pipelines a batch; Postgres runs it in order). Overlapping claims (a
	// folder and a file in it) go one at a time, so they can't both pass the
	// overlap check; claims side by side run in parallel. A claim locks each
	// folder above it shared and its own path exclusively, last, so a waiting
	// claim never holds an exclusive lock.
	b := &pgx.Batch{}
	queueLeaseLocks(b, scopeKey, resource, folders)
	// Leases on this resource that ran out are marked released ('expired').
	b.Queue(`UPDATE coordination_leases
		SET released_at = NOW(), release_status = 'expired'
		WHERE scope_key = $1 AND resource = $2 AND released_at IS NULL AND expires_at <= NOW()`, scopeKey, resource)
	b.Queue(`SELECT id, holder_agent_id, holder_session, intent, expires_at, status
		FROM coordination_leases
		WHERE scope_key = $1 AND resource = $2 AND released_at IS NULL
		FOR UPDATE`, scopeKey, resource)
	// A folder containing this resource, or a path inside it, held by someone
	// else (the resource itself is the read above). Two plain index lookups,
	// not overlapsSQL's three-way OR, which cost 5 ms a claim under load.
	b.Queue(`SELECT holder_agent_id, holder_session, intent, expires_at, resource FROM (
			(SELECT * FROM coordination_leases
				WHERE scope_key = $1 AND released_at IS NULL AND resource = ANY($5::text[]))
			UNION ALL
			(SELECT * FROM coordination_leases
				WHERE scope_key = $1 AND released_at IS NULL AND position('://' in $2) = 0
					AND resource COLLATE "C" >= $2 || '/' AND resource COLLATE "C" < $2 || '0'
					AND position('://' in resource) = 0)
		) o
		WHERE expires_at > NOW() AND NOT (holder_agent_id = $3 AND holder_session = $4)
		ORDER BY created_at LIMIT 1`, scopeKey, resource, agentID, sessionID, folders)
	b.Queue(`SELECT handoff_summary, holder_agent_id, handoff_to
		FROM coordination_leases
		WHERE scope_key = $1 AND resource = $2 AND release_status = 'handoff'
		ORDER BY released_at DESC LIMIT 1`, scopeKey, resource)
	// Someone else holding it shared (ADR 0047) refuses an exclusive claim. Read
	// under the same lock HoldResource takes, so the two can't both pass.
	b.Queue(`SELECT agent_id, session, intent, expires_at FROM coordination_intents
		WHERE scope_key = $1 AND resource = $2 AND mode = 'shared' AND expires_at > NOW()
		  AND NOT (agent_id = $3 AND session = $4)
		ORDER BY created_at LIMIT 1`, scopeKey, resource, agentID, sessionID)

	var existing struct {
		id            uuid.UUID
		holderAgentID string
		holderSession string
		intent        string
		expiresAt     time.Time
		status        json.RawMessage
	}
	var ov struct {
		holder, session, intent, resource string
		expiresAt                         time.Time
	}
	var prevHandoffSummary, prevHolder, prevHandoffTo *string
	var sh struct {
		agent, session, intent string
		expiresAt              time.Time
	}
	br := tx.SendBatch(ctx, b)
	var errExisting, errOverlap, errHandoff, errShared error
	for step, run := range []func() error{
		func() error { _, err := br.Exec(); return err },
		func() error { _, err := br.Exec(); return err },
		func() error {
			tag, err := br.Exec()
			if err == nil && tag.RowsAffected() > 0 {
				metrics.CoordinationExpirations.Add(float64(tag.RowsAffected()))
			}
			return err
		},
		func() error {
			errExisting = br.QueryRow().Scan(&existing.id, &existing.holderAgentID, &existing.holderSession, &existing.intent, &existing.expiresAt, &existing.status)
			return nil
		},
		func() error {
			errOverlap = br.QueryRow().Scan(&ov.holder, &ov.session, &ov.intent, &ov.expiresAt, &ov.resource)
			return nil
		},
		func() error {
			errHandoff = br.QueryRow().Scan(&prevHandoffSummary, &prevHolder, &prevHandoffTo)
			return nil
		},
		func() error {
			errShared = br.QueryRow().Scan(&sh.agent, &sh.session, &sh.intent, &sh.expiresAt)
			return nil
		},
	} {
		if err := run(); err != nil {
			br.Close()
			return nil, fmt.Errorf("claim step %d: %w", step, err)
		}
	}
	if err := br.Close(); err != nil {
		return nil, err
	}

	if errExisting == nil {
		// Active lease exists
		if existing.holderAgentID == agentID && existing.holderSession == sessionID {
			// Re-claiming your own active lease extends it (idempotent). Another
			// session of the same agent (say Cursor and Claude Code on one
			// account) is a different holder and is denied below.
			if staleStatus(existing.status, status, time.Now()) {
				if err := tx.Commit(ctx); err != nil {
					return nil, err
				}
				metrics.CoordinationClaims.WithLabelValues("granted").Inc()
				return &ClaimResult{Granted: true, Ignored: true, LeaseID: &existing.id, ExpiresAt: &existing.expiresAt}, nil
			}
			var newExpires time.Time
			if err := tx.QueryRow(ctx, `UPDATE coordination_leases
				SET expires_at = NOW() + $2, heartbeat_at = NOW(),
					intent = CASE WHEN $3 != '' THEN $3 ELSE intent END,
					repo_id = CASE WHEN $4 != '' THEN $4 ELSE repo_id END,
					status = COALESCE($5::jsonb, status)
				WHERE id = $1 RETURNING expires_at`, existing.id, ttl, intent, repoID, newStatus).Scan(&newExpires); err != nil {
				return nil, err
			}
			if err := tx.Commit(ctx); err != nil {
				return nil, err
			}
			metrics.CoordinationClaims.WithLabelValues("granted").Inc()
			return &ClaimResult{Granted: true, LeaseID: &existing.id, ExpiresAt: &newExpires}, nil
		}
		// Held by another agent
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		metrics.CoordinationClaims.WithLabelValues("denied").Inc()
		return &ClaimResult{
			Granted:       false,
			Holder:        existing.holderAgentID,
			HolderSession: existing.holderSession,
			Intent:        existing.intent,
			ExpiresAt:     &existing.expiresAt,
		}, nil
	} else if !errors.Is(errExisting, pgx.ErrNoRows) {
		return nil, errExisting
	}

	if errOverlap == nil {
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		metrics.CoordinationClaims.WithLabelValues("denied").Inc()
		return &ClaimResult{
			Granted:        false,
			Holder:         ov.holder,
			HolderSession:  ov.session,
			HolderResource: ov.resource,
			Intent:         ov.intent,
			ExpiresAt:      &ov.expiresAt,
		}, nil
	} else if !errors.Is(errOverlap, pgx.ErrNoRows) {
		return nil, errOverlap
	}
	if errShared == nil {
		if err := tx.Commit(ctx); err != nil {
			return nil, err
		}
		metrics.CoordinationClaims.WithLabelValues("denied").Inc()
		return &ClaimResult{Granted: false, Holder: sh.agent, HolderSession: sh.session, HolderMode: "shared",
			Intent: sh.intent, ExpiresAt: &sh.expiresAt}, nil
	} else if !errors.Is(errShared, pgx.ErrNoRows) {
		return nil, errShared
	}

	// A released or expired card still knows when its session last changed. A
	// late tool must not bring a finished session back to life.
	if newStatus != nil {
		var last json.RawMessage
		err := tx.QueryRow(ctx, `SELECT status FROM coordination_leases
			WHERE scope_key = $1 AND resource = $2 AND holder_agent_id = $3 AND holder_session = $4
				AND released_at > NOW() - INTERVAL '7 days'
			ORDER BY released_at DESC LIMIT 1`, scopeKey, resource, agentID, sessionID).Scan(&last)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
		if staleStatus(last, status, time.Now()) {
			if err := tx.Commit(ctx); err != nil {
				return nil, err
			}
			metrics.CoordinationClaims.WithLabelValues("granted").Inc()
			return &ClaimResult{Granted: true, Ignored: true}, nil
		}
	}

	// No active lease: pass on the last handoff note for this resource.
	var handoffSummary, handoffFrom string
	if errHandoff == nil {
		targetedToUser := userID != nil && prevHandoffTo != nil && *prevHandoffTo == "person:"+userID.String()
		if prevHandoffSummary != nil && (prevHandoffTo == nil || *prevHandoffTo == "" || *prevHandoffTo == agentID || targetedToUser) {
			handoffSummary = *prevHandoffSummary
			if prevHolder != nil {
				handoffFrom = *prevHolder
			}
		}
	} else if !errors.Is(errHandoff, pgx.ErrNoRows) {
		return nil, errHandoff
	}

	// 4. Insert new lease
	leaseID := uuid.New()
	var expiresAt time.Time
	err = tx.QueryRow(ctx, `INSERT INTO coordination_leases 
		(id, scope_key, resource, holder_agent_id, holder_session, intent, created_at, heartbeat_at, expires_at, repo_id, status)
		VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW(), NOW() + $7, $8, COALESCE($9::jsonb, '{}'::jsonb))
		ON CONFLICT (scope_key, resource) WHERE released_at IS NULL DO NOTHING
		RETURNING expires_at`,
		leaseID, scopeKey, resource, agentID, sessionID, intent, ttl, repoID, newStatus).Scan(&expiresAt)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.Is(err, pgx.ErrNoRows) || (errors.As(err, &pgErr) && pgErr.Code == "23505") {
			// Another concurrent transaction won the race and inserted the lease
			var conflictHolder, conflictSession, conflictIntent string
			var conflictExpires time.Time
			queryErr := tx.QueryRow(ctx, `SELECT holder_agent_id, holder_session, intent, expires_at 
				FROM coordination_leases 
				WHERE scope_key = $1 AND resource = $2 AND released_at IS NULL`, scopeKey, resource).
				Scan(&conflictHolder, &conflictSession, &conflictIntent, &conflictExpires)
			if queryErr != nil {
				return nil, queryErr
			}
			if err := tx.Commit(ctx); err != nil {
				return nil, err
			}
			metrics.CoordinationClaims.WithLabelValues("denied").Inc()
			return &ClaimResult{
				Granted:       false,
				Holder:        conflictHolder,
				HolderSession: conflictSession,
				Intent:        conflictIntent,
				ExpiresAt:     &conflictExpires,
			}, nil
		}
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	metrics.CoordinationClaims.WithLabelValues("granted").Inc()
	return &ClaimResult{
		Granted:        true,
		LeaseID:        &leaseID,
		ExpiresAt:      &expiresAt,
		HandoffSummary: handoffSummary,
		HandoffFrom:    handoffFrom,
	}, nil
}

// HeartbeatLease extends expires_at for the holder's lease.
func (s *Store) HeartbeatLease(ctx context.Context, scopeKey, agentID, sessionID string, leaseID *uuid.UUID, resource string, ttl time.Duration) (*time.Time, error) {
	ttl = clampTTL(ttl)
	sessionID = sessionOrDefault(sessionID)
	resource = NormalizeResource(resource)

	// Resolve the row without locking it. An ID request need not supply a
	// path, and a resource request must not renew a replacement lease if
	// the same session releases and reclaims it while we wait.
	var id uuid.UUID
	var err error
	if leaseID != nil {
		id = *leaseID
		err = s.Pool.QueryRow(ctx, `SELECT resource FROM coordination_leases
			WHERE id=$1 AND scope_key=$2 AND holder_agent_id=$3 AND released_at IS NULL`,
			id, scopeKey, agentID).Scan(&resource)
	} else if resource != "" {
		err = s.Pool.QueryRow(ctx, `SELECT id FROM coordination_leases
			WHERE resource=$1 AND scope_key=$2 AND holder_agent_id=$3 AND holder_session=$4 AND released_at IS NULL`,
			resource, scopeKey, agentID, sessionID).Scan(&id)
	} else {
		return nil, fmt.Errorf("lease_id or resource is required")
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrLeaseNotFound
	}
	if err != nil {
		return nil, err
	}

	// SendBatch runs these statements in one implicit transaction. Lock the
	// row in its own statement: UPDATE can evaluate its predicate before a
	// row-lock wait, and NOW() would still report transaction start (#661).
	b := &pgx.Batch{}
	queueLeaseLocks(b, scopeKey, resource, containingFolders(resource))
	b.Queue(`SELECT id FROM coordination_leases WHERE id=$1 FOR UPDATE`, id)
	var newExpires time.Time
	b.Queue(`UPDATE coordination_leases
		SET expires_at = clock_timestamp() + $2, heartbeat_at = clock_timestamp()
		WHERE id=$1 AND scope_key=$3 AND resource=$4 AND holder_agent_id=$5
		  AND ($6 OR holder_session=$7) AND released_at IS NULL AND expires_at > clock_timestamp()
		RETURNING expires_at`, id, ttl, scopeKey, resource, agentID, leaseID != nil, sessionID).QueryRow(func(row pgx.Row) error {
		return row.Scan(&newExpires)
	})
	err = s.Pool.SendBatch(ctx, b).Close()
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrLeaseNotFound
	}
	if err != nil {
		return nil, err
	}
	return &newExpires, nil
}

// ReleaseLease releases the active lease held by the caller.
func (s *Store) ReleaseLease(ctx context.Context, scopeKey, agentID, sessionID string, leaseID *uuid.UUID, resource, status string) error {
	sessionID = sessionOrDefault(sessionID)
	if status != "completed" && status != "abandoned" {
		status = "completed"
	}
	resource = NormalizeResource(resource)

	var tag pgconn.CommandTag
	var err error
	if leaseID != nil {
		tag, err = s.Pool.Exec(ctx, `UPDATE coordination_leases 
			SET released_at = NOW(), release_status = $4
			WHERE id = $1 AND scope_key = $2 AND holder_agent_id = $3 AND released_at IS NULL`,
			*leaseID, scopeKey, agentID, status)
	} else if resource != "" {
		tag, err = s.Pool.Exec(ctx, `UPDATE coordination_leases 
			SET released_at = NOW(), release_status = $4
			WHERE resource = $1 AND scope_key = $2 AND holder_agent_id = $3 AND holder_session = $5 AND released_at IS NULL`,
			resource, scopeKey, agentID, status, sessionID)
	} else {
		return fmt.Errorf("lease_id or resource is required")
	}

	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrLeaseNotFound
	}
	return nil
}

// HandoffLease releases the caller's lease with status 'handoff' and records
// the summary for the next claimer. With no active lease, the handoff note is
// still recorded (as an already-released lease), so tools can hand off work
// they only logged an intent for. It fails only when someone else holds the
// resource.
func (s *Store) HandoffLease(ctx context.Context, scopeKey, agentID, sessionID string, leaseID *uuid.UUID, resource, summary, nextAgentID string) error {
	resource = NormalizeResource(resource)
	sessionID = sessionOrDefault(sessionID)
	var nextTo *string
	if nextAgentID != "" {
		nextTo = &nextAgentID
	}
	if leaseID == nil && resource == "" {
		return fmt.Errorf("lease_id or resource is required")
	}

	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	var tag pgconn.CommandTag
	if leaseID != nil {
		tag, err = tx.Exec(ctx, `UPDATE coordination_leases
			SET released_at = NOW(), release_status = 'handoff', handoff_summary = $4, handoff_to = $5
			WHERE id = $1 AND scope_key = $2 AND holder_agent_id = $3 AND released_at IS NULL`,
			*leaseID, scopeKey, agentID, summary, nextTo)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return ErrLeaseNotFound
		}
	} else {
		tag, err = tx.Exec(ctx, `UPDATE coordination_leases
			SET released_at = NOW(), release_status = 'handoff', handoff_summary = $4, handoff_to = $5
			WHERE resource = $1 AND scope_key = $2 AND holder_agent_id = $3 AND holder_session = $6 AND released_at IS NULL`,
			resource, scopeKey, agentID, summary, nextTo, sessionID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			var held bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM coordination_leases
				WHERE scope_key = $1 AND resource = $2 AND released_at IS NULL AND expires_at > NOW())`,
				scopeKey, resource).Scan(&held); err != nil {
				return err
			}
			if held {
				return ErrLeaseHeldByOther
			}
			if _, err := tx.Exec(ctx, `INSERT INTO coordination_leases
				(id, scope_key, resource, holder_agent_id, holder_session, intent, created_at, heartbeat_at, expires_at,
				 released_at, release_status, handoff_summary, handoff_to)
				VALUES ($1, $2, $3, $4, $5, '', NOW(), NOW(), NOW(), NOW(), 'handoff', $6, $7)`,
				uuid.New(), scopeKey, resource, agentID, sessionID, summary, nextTo); err != nil {
				return err
			}
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	metrics.CoordinationHandoffs.Inc()
	return nil
}

// CheckCoordination returns allow, warn (active intent by others), or block (active lease by others).
func (s *Store) CheckCoordination(ctx context.Context, scopeKey, resource, agentID, sessionID, intent string) (*CheckResult, error) {
	sessionID = sessionOrDefault(sessionID)
	resource = NormalizeResource(resource)
	if resource == "" {
		return nil, fmt.Errorf("resource is required")
	}

	// 1. An active lease by someone else on this resource, a folder
	// containing it, or a path inside it blocks. Your own leases allow.
	var holderID, holderSession, holderIntent, heldResource string
	var expiresAt, heartbeatAt time.Time
	err := s.Pool.QueryRow(ctx, `SELECT holder_agent_id, holder_session, intent, expires_at, resource, heartbeat_at
		FROM coordination_leases 
		WHERE scope_key = $1 AND released_at IS NULL AND expires_at > NOW() AND `+overlapsSQL+`
			AND NOT (holder_agent_id = $3 AND holder_session = $4)
		ORDER BY (resource = $2) DESC, created_at LIMIT 1`,
		scopeKey, resource, agentID, sessionID, containingFolders(resource)).Scan(&holderID, &holderSession, &holderIntent, &expiresAt, &heldResource, &heartbeatAt)

	if err == nil {
		// A block by a holder that stopped heartbeating is likely a false block.
		decision := "block"
		if time.Since(heartbeatAt) > LeaseHolderQuiet {
			decision = "block_stale"
		}
		metrics.CoordinationChecks.WithLabelValues(decision).Inc()
		// Retain only the project prefix for team metrics, never the checked filename.
		prefix := ""
		if project, _, ok := strings.Cut(resource, "/"); ok && strings.HasPrefix(scopeKey, "team:") {
			prefix = project + "/"
		}
		s.recordHealth(ctx, scopeKey, agentID, sessionID, decision, prefix)
		reason := fmt.Sprintf("Resource '%s' is currently claimed by session '%s'.", resource, holderSession)
		if heldResource != resource {
			reason = fmt.Sprintf("Resource '%s' overlaps '%s', currently claimed by session '%s'.", resource, heldResource, holderSession)
		}
		return &CheckResult{
			Decision: "block",
			Reason:   reason,
			Details: map[string]any{
				"agent":      holderID,
				"session":    holderSession,
				"resource":   heldResource,
				"reason":     holderIntent,
				"expires_at": expiresAt,
			},
		}, nil
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}

	// 2. Check for active intents by others
	rows, err := s.Pool.Query(ctx, `SELECT agent_id, intent, expires_at 
		FROM coordination_intents 
		WHERE scope_key = $1 AND `+overlapsSQL+` AND NOT (agent_id = $3 AND session = $4) AND expires_at > NOW()`,
		scopeKey, resource, agentID, sessionID, containingFolders(resource))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var intents []map[string]any
	for rows.Next() {
		var a, it string
		var exp time.Time
		if err := rows.Scan(&a, &it, &exp); err != nil {
			return nil, err
		}
		intents = append(intents, map[string]any{
			"agent":      a,
			"intent":     it,
			"resource":   resource,
			"expires_at": exp,
		})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	if len(intents) > 0 {
		metrics.CoordinationChecks.WithLabelValues("warn").Inc()
		return &CheckResult{
			Decision: "warn",
			Reason:   fmt.Sprintf("Active intent(s) logged by other agents for '%s'", resource),
			Details: map[string]any{
				"intents": intents,
			},
			Suggestions: []string{"Coordinate via chat", "Check related files"},
		}, nil
	}

	metrics.CoordinationChecks.WithLabelValues("allow").Inc()
	return &CheckResult{Decision: "allow"}, nil
}

// ActiveCoordination lists active leases and intents in the scope, optionally filtered by resource prefix.
func (s *Store) ActiveCoordination(ctx context.Context, scopeKey, resourcePrefix string) ([]Lease, []Intent, error) {
	resourcePrefix = NormalizeResource(resourcePrefix)

	var leaseRows pgx.Rows
	var err error
	if resourcePrefix != "" {
		leaseRows, err = s.Pool.Query(ctx, `SELECT id, scope_key, resource, holder_agent_id, holder_session, intent, created_at, heartbeat_at, expires_at, released_at, release_status, handoff_summary, handoff_to, status, repo_id
			FROM coordination_leases 
			WHERE scope_key = $1 AND released_at IS NULL AND expires_at > NOW() AND (resource = $2 OR resource LIKE $2 || '/%')
			ORDER BY created_at DESC`, scopeKey, resourcePrefix)
	} else {
		leaseRows, err = s.Pool.Query(ctx, `SELECT id, scope_key, resource, holder_agent_id, holder_session, intent, created_at, heartbeat_at, expires_at, released_at, release_status, handoff_summary, handoff_to, status, repo_id
			FROM coordination_leases 
			WHERE scope_key = $1 AND released_at IS NULL AND expires_at > NOW()
			ORDER BY created_at DESC`, scopeKey)
	}
	if err != nil {
		return nil, nil, err
	}
	defer leaseRows.Close()

	leases := []Lease{}
	for leaseRows.Next() {
		var l Lease
		if err := leaseRows.Scan(&l.ID, &l.ScopeKey, &l.Resource, &l.HolderAgentID, &l.HolderSession, &l.Intent,
			&l.CreatedAt, &l.HeartbeatAt, &l.ExpiresAt, &l.ReleasedAt, &l.ReleaseStatus, &l.HandoffSummary, &l.HandoffTo, &l.Status, &l.RepoID); err != nil {
			return nil, nil, err
		}
		leases = append(leases, l)
	}
	if err := leaseRows.Err(); err != nil {
		return nil, nil, err
	}

	var intentRows pgx.Rows
	if resourcePrefix != "" {
		intentRows, err = s.Pool.Query(ctx, `SELECT id, scope_key, resource, agent_id, session, intent, created_at, expires_at, from_person, COALESCE(mode, ''), repo_id, warning_pending, receipt_requested, received_at
			FROM coordination_intents 
			WHERE scope_key = $1 AND expires_at > NOW() AND (resource = $2 OR resource LIKE $2 || '/%')
			ORDER BY created_at DESC`, scopeKey, resourcePrefix)
	} else {
		intentRows, err = s.Pool.Query(ctx, `SELECT id, scope_key, resource, agent_id, session, intent, created_at, expires_at, from_person, COALESCE(mode, ''), repo_id, warning_pending, receipt_requested, received_at
			FROM coordination_intents 
			WHERE scope_key = $1 AND expires_at > NOW()
			ORDER BY created_at DESC`, scopeKey)
	}
	if err != nil {
		return nil, nil, err
	}
	defer intentRows.Close()

	intents := []Intent{}
	for intentRows.Next() {
		var it Intent
		if err := intentRows.Scan(&it.ID, &it.ScopeKey, &it.Resource, &it.AgentID, &it.Session, &it.Intent, &it.CreatedAt, &it.ExpiresAt, &it.FromPerson, &it.Mode, &it.RepoID, &it.WarningPending, &it.ReceiptRequested, &it.ReceivedAt); err != nil {
			return nil, nil, err
		}
		intents = append(intents, it)
	}
	if err := intentRows.Err(); err != nil {
		return nil, nil, err
	}

	return leases, intents, nil
}

// RecentAgentLeases returns live agent cards and terminal cards retained for seven days.
func (s *Store) RecentAgentLeases(ctx context.Context, scopeKey string) ([]Lease, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id, scope_key, resource, holder_agent_id, holder_session, intent, created_at, heartbeat_at, expires_at, released_at, release_status, handoff_summary, handoff_to, status, repo_id
		FROM coordination_leases
		WHERE scope_key=$1 AND resource LIKE 'agents/%' AND (released_at IS NULL OR released_at > NOW() - INTERVAL '7 days')
		ORDER BY COALESCE(released_at, heartbeat_at) DESC`, scopeKey)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Lease{}
	for rows.Next() {
		var l Lease
		if err := rows.Scan(&l.ID, &l.ScopeKey, &l.Resource, &l.HolderAgentID, &l.HolderSession, &l.Intent, &l.CreatedAt, &l.HeartbeatAt, &l.ExpiresAt, &l.ReleasedAt, &l.ReleaseStatus, &l.HandoffSummary, &l.HandoffTo, &l.Status, &l.RepoID); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

// LogIntent records a soft, non-blocking intent.
func (s *Store) LogIntent(ctx context.Context, scopeKey, resource, agentID, sessionID, intent string, ttl time.Duration, fromPerson bool, repoIDs ...string) (*Intent, error) {
	return s.logIntent(ctx, scopeKey, resource, agentID, sessionID, intent, ttl, fromPerson, false, repoIDs...)
}

// ReceiveMessages records the first client pickup. Session labels on shared
// keys are advisory. Never use this receipt as proof of identity or consent.
func (s *Store) ReceiveMessages(ctx context.Context, scope, session string, ids []uuid.UUID) error {
	_, err := s.Pool.Exec(ctx, `UPDATE coordination_intents SET received_at=NOW()
        WHERE scope_key=$1 AND resource=$2 AND id=ANY($3::uuid[])
        AND receipt_requested AND received_at IS NULL AND expires_at > NOW()`, scope, "inbox/"+session, ids)
	return err
}

func (s *Store) LogTrackedMessage(ctx context.Context, scope, resource, agentID, session, text string, ttl time.Duration, person bool) (*Intent, error) {
	if !strings.HasPrefix(resource, "inbox/") || resource == "inbox/" {
		return nil, fmt.Errorf("expected inbox resource")
	}
	return s.logIntent(ctx, scope, resource, agentID, session, text, ttl, person, true)
}

func (s *Store) logIntent(ctx context.Context, scopeKey, resource, agentID, sessionID, intent string, ttl time.Duration, fromPerson, tracked bool, repoIDs ...string) (*Intent, error) {
	repoID := ""
	if len(repoIDs) > 0 {
		repoID = NormalizeRepoID(repoIDs[0])
	}
	sessionID = sessionOrDefault(sessionID)
	resource = NormalizeResource(resource)
	if resource == "" {
		return nil, fmt.Errorf("resource is required")
	}
	ttl = clampTTL(ttl)
	// An agent or tool repeating itself (a monitor rescanning every few seconds)
	// refreshes the same message instead of adding a copy: one account's list
	// reached 12,765 copies of 48 messages and stopped the hooks reading their
	// inbox. A person's messages always go in: two "yes" answer two prompts.
	if !fromPerson && sessionID != "user" {
		var same Intent
		err := s.Pool.QueryRow(ctx, `UPDATE coordination_intents SET expires_at = GREATEST(expires_at, NOW() + $6), repo_id=CASE WHEN $8 != '' THEN $8 ELSE repo_id END
			WHERE id = (SELECT id FROM coordination_intents
				WHERE scope_key = $1 AND (resource COLLATE "C") = $2 AND session = $3 AND intent = $4 AND agent_id = $5
				  AND created_at > NOW() - $7::interval AND expires_at > NOW() AND receipt_requested=$9
				ORDER BY created_at DESC LIMIT 1)
			RETURNING id, created_at, expires_at, receipt_requested, received_at`,
			scopeKey, resource, sessionID, intent, agentID, ttl, intentRepeatWindow.String(), repoID, tracked).Scan(&same.ID, &same.CreatedAt, &same.ExpiresAt, &same.ReceiptRequested, &same.ReceivedAt)
		if err == nil {
			same.ScopeKey, same.Resource, same.AgentID, same.Session, same.Intent = scopeKey, resource, agentID, sessionID, intent
			return &same, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
	}
	id := uuid.New()
	var createdAt, expiresAt time.Time
	err := s.Pool.QueryRow(ctx, `INSERT INTO coordination_intents 
		(id, scope_key, resource, agent_id, session, intent, created_at, expires_at, from_person, repo_id, receipt_requested)
		VALUES ($1, $2, $3, $4, $7, $5, NOW(), NOW() + $6, $8, $9, $10)
		RETURNING created_at, expires_at`,
		id, scopeKey, resource, agentID, intent, ttl, sessionID, fromPerson, repoID, tracked).Scan(&createdAt, &expiresAt)
	if err != nil {
		return nil, err
	}
	return &Intent{
		ID:               id,
		ScopeKey:         scopeKey,
		RepoID:           repoID,
		Resource:         resource,
		AgentID:          agentID,
		Session:          sessionID,
		Intent:           intent,
		CreatedAt:        createdAt,
		ExpiresAt:        expiresAt,
		FromPerson:       fromPerson,
		ReceiptRequested: tracked,
	}, nil
}

// intentRepeatWindow is how long an identical message from the same agent
// refreshes the earlier one; after it, a repeat is a new reminder.
const intentRepeatWindow = 10 * time.Minute

// coordinationRetention is how long released leases and expired intents are
// kept (for handoff notes and audit) before they are purged.
const coordinationRetention = 30 * 24 * time.Hour

// PurgeCoordination deletes leases released, and intents expired, before
// olderThan ago. Active leases are never touched.
func (s *Store) PurgeCoordination(ctx context.Context, olderThan time.Duration) (int64, error) {
	a, err := s.Pool.Exec(ctx, `DELETE FROM coordination_leases WHERE released_at IS NOT NULL AND released_at < NOW() - $1::interval`, olderThan)
	if err != nil {
		return 0, err
	}
	b, err := s.Pool.Exec(ctx, `DELETE FROM coordination_intents WHERE expires_at < NOW() - $1::interval`, olderThan)
	if err != nil {
		return 0, err
	}
	c, err := s.Pool.Exec(ctx, `DELETE FROM coordination_events WHERE created_at < NOW() - $1::interval`, olderThan)
	if err != nil {
		return 0, err
	}
	d, err := s.Pool.Exec(ctx, `DELETE FROM push_waits WHERE pushed_at < NOW() - $1::interval`, olderThan)
	if err != nil {
		return 0, err
	}
	// A machine's presence is stale after 30 s; a day is plenty to keep it.
	e, err := s.Pool.Exec(ctx, `DELETE FROM coordination_presence WHERE updated_at < NOW() - INTERVAL '1 day'`)
	if err != nil {
		return 0, err
	}
	f, err := s.Pool.Exec(ctx, `DELETE FROM coordination_activity WHERE created_at < NOW() - $1::interval`, activityRetention)
	if err != nil {
		return 0, err
	}
	g, err := s.Pool.Exec(ctx, `DELETE FROM coordination_conflict_notices WHERE notified_at < NOW() - $1::interval`, olderThan)
	if err != nil {
		return 0, err
	}
	return a.RowsAffected() + b.RowsAffected() + c.RowsAffected() + d.RowsAffected() + e.RowsAffected() + f.RowsAffected() + g.RowsAffected(), nil
}

// RunCoordinationPurge purges old coordination rows every hour until ctx ends.
func RunCoordinationPurge(ctx context.Context, s *Store) {
	t := time.NewTicker(time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if _, err := s.PurgeCoordination(ctx, coordinationRetention); err != nil && ctx.Err() == nil {
			slog.Warn("coordination purge failed", "err", err)
		}
	}
}
