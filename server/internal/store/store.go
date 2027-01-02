// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package store contains all Postgres queries used by the API.
package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pgvector/pgvector-go"

	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
)

type Store struct {
	Pool *pgxpool.Pool
	RLS  *db.RLSPool
}

func New(pool *pgxpool.Pool) *Store { return &Store{Pool: pool, RLS: db.NewRLSPool(pool)} }

func (s *Store) Ping(ctx context.Context) error {
	_, err := s.Pool.Exec(ctx, "SELECT 1")
	return err
}

// VectorReady reports whether the pgvector extension is installed.
func (s *Store) VectorReady(ctx context.Context) bool {
	var ok bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector')`).Scan(&ok)
	return err == nil && ok
}

// --- Identities -------------------------------------------------------------

// CreateIdentity registers a public key. Re-registering an existing key is a
// no-op: it never changes the owner or tenant of an existing identity.
func (s *Store) CreateIdentity(ctx context.Context, id string, userID *uuid.UUID, tenantID uuid.UUID) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO agent_identities (id, user_id, tenant_id, created_at)
		VALUES ($1, $2, $3, NOW()) ON CONFLICT (id) DO NOTHING`, id, userID, tenantID)
	return err
}

func (s *Store) GetIdentity(ctx context.Context, id string) (*domain.AgentIdentity, error) {
	var a domain.AgentIdentity
	err := s.Pool.QueryRow(ctx, `SELECT id, user_id, tenant_id, created_at FROM agent_identities WHERE id = $1`, id).
		Scan(&a.ID, &a.UserID, &a.TenantID, &a.CreatedAt)
	return nilIfNoRows(&a, err)
}

// EndUser returns the identity of a tenant's end user, named by the
// customer's own user ID (ADR 0025); nil if it does not exist yet.
func (s *Store) EndUser(ctx context.Context, tenantID uuid.UUID, externalID string) (*domain.AgentIdentity, error) {
	var a domain.AgentIdentity
	err := s.Pool.QueryRow(ctx, `SELECT id, user_id, tenant_id, created_at FROM agent_identities
		WHERE tenant_id = $1 AND external_id = $2`, tenantID, externalID).
		Scan(&a.ID, &a.UserID, &a.TenantID, &a.CreatedAt)
	return nilIfNoRows(&a, err)
}

// EnsureEndUser creates a tenant's end user with id unless it exists, and
// returns it. Concurrent first requests for the same user get the same one.
func (s *Store) EnsureEndUser(ctx context.Context, tenantID uuid.UUID, externalID, id string) (*domain.AgentIdentity, error) {
	if _, err := s.Pool.Exec(ctx, `INSERT INTO agent_identities (id, tenant_id, external_id, created_at)
		VALUES ($1, $2, $3, NOW()) ON CONFLICT (tenant_id, external_id) WHERE external_id IS NOT NULL DO NOTHING`,
		id, tenantID, externalID); err != nil {
		return nil, err
	}
	return s.EndUser(ctx, tenantID, externalID)
}

func (s *Store) GetIdentityByUser(ctx context.Context, userID uuid.UUID) (*domain.AgentIdentity, error) {
	var a domain.AgentIdentity
	err := s.Pool.QueryRow(ctx, `SELECT id, user_id, tenant_id, created_at FROM agent_identities
		WHERE user_id = $1 ORDER BY created_at LIMIT 1`, userID).
		Scan(&a.ID, &a.UserID, &a.TenantID, &a.CreatedAt)
	return nilIfNoRows(&a, err)
}

// --- Agent keys (ADR 0013) ---------------------------------------------------

// Key roles: a signing key acts for the agent; a recovery key may only manage
// keys.
const (
	KeySigning  = "signing"
	KeyRecovery = "recovery"
)

// ErrKeyInUse means the public key already belongs to an agent (possibly
// revoked); keys are never reused.
var ErrKeyInUse = errors.New("key already in use")

type AgentKey struct {
	PublicKey string     `json:"public_key"`
	Role      string     `json:"role"`
	CreatedAt time.Time  `json:"created_at"`
	RevokedAt *time.Time `json:"revoked_at,omitempty"`
}

// ActiveKeyRole returns the role of an active key of the agent, or "" when
// the key is not an active key of that agent.
func (s *Store) ActiveKeyRole(ctx context.Context, agentID, publicKey string) (string, error) {
	var role string
	err := s.Pool.QueryRow(ctx, `SELECT role FROM agent_keys
		WHERE agent_id = $1 AND public_key = $2 AND revoked_at IS NULL`, agentID, publicKey).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return role, err
}

// KeyAgent returns the agent a public key belongs to (active or revoked), or "".
func (s *Store) KeyAgent(ctx context.Context, publicKey string) (string, error) {
	var id string
	err := s.Pool.QueryRow(ctx, `SELECT agent_id FROM agent_keys WHERE public_key = $1`, publicKey).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return id, err
}

func (s *Store) ListAgentKeys(ctx context.Context, agentID string) ([]AgentKey, error) {
	rows, err := s.Pool.Query(ctx, `SELECT public_key, role, created_at, revoked_at FROM agent_keys
		WHERE agent_id = $1 ORDER BY created_at, public_key`, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	keys := []AgentKey{}
	for rows.Next() {
		var k AgentKey
		if err := rows.Scan(&k.PublicKey, &k.Role, &k.CreatedAt, &k.RevokedAt); err != nil {
			return nil, err
		}
		keys = append(keys, k)
	}
	return keys, rows.Err()
}

func (s *Store) AddAgentKey(ctx context.Context, agentID, publicKey, role string) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO agent_keys (public_key, agent_id, role) VALUES ($1, $2, $3)`,
		publicKey, agentID, role)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return ErrKeyInUse
	}
	return err
}

// Results of RevokeAgentKey.
var (
	ErrKeyNotFound = errors.New("key not found")
	ErrLastKey     = errors.New("last signing key")
)

// RevokeAgentKey revokes an active key. The agent's last active signing key
// may go only while an active recovery key remains or the agent has an owner,
// so nobody is locked out by accident. The check and the revocation run in
// one transaction with the agent's keys locked.
func (s *Store) RevokeAgentKey(ctx context.Context, agentID, publicKey string) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var owned bool
	if err := tx.QueryRow(ctx, `SELECT user_id IS NOT NULL FROM agent_identities WHERE id = $1 FOR UPDATE`, agentID).Scan(&owned); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrKeyNotFound
		}
		return err
	}
	var role string
	err = tx.QueryRow(ctx, `SELECT role FROM agent_keys WHERE agent_id = $1 AND public_key = $2 AND revoked_at IS NULL`,
		agentID, publicKey).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrKeyNotFound
	} else if err != nil {
		return err
	}
	if role == KeySigning && !owned {
		var otherSigning, recovery int
		if err := tx.QueryRow(ctx, `SELECT count(*) FILTER (WHERE role = 'signing' AND public_key <> $2),
				count(*) FILTER (WHERE role = 'recovery')
			FROM agent_keys WHERE agent_id = $1 AND revoked_at IS NULL`, agentID, publicKey).Scan(&otherSigning, &recovery); err != nil {
			return err
		}
		if otherSigning == 0 && recovery == 0 {
			return ErrLastKey
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE agent_keys SET revoked_at = NOW() WHERE public_key = $1`, publicKey); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (s *Store) DeleteIdentity(ctx context.Context, id string) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `DELETE FROM agent_identities WHERE id = $1`, id); err != nil {
		return err
	}
	if err := deleteScopes(ctx, tx, "agent:"+id); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// --- Users & sessions ---------------------------------------------------------

func (s *Store) GetUserByEmail(ctx context.Context, email string, tenantID uuid.UUID) (*domain.User, error) {
	var u domain.User
	err := s.Pool.QueryRow(ctx, `SELECT id, email, tenant_id, otp_code, otp_expires_at, otp_attempts, created_at
		FROM users WHERE email = $1 AND tenant_id = $2`, email, tenantID).
		Scan(&u.ID, &u.Email, &u.TenantID, &u.OTPHash, &u.OTPExpiresAt, &u.OTPAttempts, &u.CreatedAt)
	return nilIfNoRows(&u, err)
}

func (s *Store) EnsureUser(ctx context.Context, email string, tenantID uuid.UUID) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO users (id, email, tenant_id, created_at) VALUES ($1, $2, $3, NOW())
		ON CONFLICT (email, tenant_id) DO NOTHING`, uuid.New(), email, tenantID)
	return err
}

func (s *Store) SetUserOTP(ctx context.Context, email string, tenantID uuid.UUID, otpHash string, expires time.Time) error {
	_, err := s.Pool.Exec(ctx, `UPDATE users SET otp_code = $1, otp_expires_at = $2, otp_attempts = 0
		WHERE email = $3 AND tenant_id = $4`, otpHash, expires, email, tenantID)
	return err
}

// ReserveOTPAttempt counts a verification attempt before the code is
// checked. It reports false once max attempts have been used, so concurrent
// guesses cannot get past the limit.
func (s *Store) ReserveOTPAttempt(ctx context.Context, userID uuid.UUID, max int) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `UPDATE users SET otp_attempts = otp_attempts + 1
		WHERE id = $1 AND otp_code IS NOT NULL AND otp_attempts < $2`, userID, max)
	return tag.RowsAffected() > 0, err
}

// ConsumeUserOTP clears the code if it is still the given one, so each code
// signs in at most once.
func (s *Store) ConsumeUserOTP(ctx context.Context, userID uuid.UUID, otpHash string) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `UPDATE users SET otp_code = NULL, otp_expires_at = NULL, otp_attempts = 0
		WHERE id = $1 AND otp_code = $2`, userID, otpHash)
	return tag.RowsAffected() > 0, err
}

func (s *Store) CreateSession(ctx context.Context, userID, tenantID uuid.UUID, tokenHash string, expires time.Time) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO sessions (id, user_id, tenant_id, token_hash, expires_at, created_at)
		VALUES ($1, $2, $3, $4, $5, NOW())`, uuid.New(), userID, tenantID, tokenHash, expires)
	return err
}

func (s *Store) GetSessionByTokenHash(ctx context.Context, tokenHash string) (*domain.Session, error) {
	var ses domain.Session
	err := s.Pool.QueryRow(ctx, `SELECT id, user_id, tenant_id, expires_at FROM sessions WHERE token_hash = $1`, tokenHash).
		Scan(&ses.ID, &ses.UserID, &ses.TenantID, &ses.ExpiresAt)
	return nilIfNoRows(&ses, err)
}

func (s *Store) DeleteSessionByTokenHash(ctx context.Context, tokenHash string) error {
	_, err := s.Pool.Exec(ctx, `DELETE FROM sessions WHERE token_hash = $1`, tokenHash)
	return err
}

// --- API keys -------------------------------------------------------------------

type APIKey struct {
	ID         uuid.UUID  `json:"id"`
	Name       string     `json:"name"`
	Prefix     string     `json:"prefix"`
	CreatedAt  time.Time  `json:"created_at"`
	LastUsedAt *time.Time `json:"last_used_at"`
	// TeamID is the team the key acts in (ADR 0045); nil is personal.
	TeamID *uuid.UUID `json:"team_id"`
}

// MarkTaskVerifierKey lets key id submit trusted task verifications (#361).
func (s *Store) MarkTaskVerifierKey(ctx context.Context, id uuid.UUID) error {
	_, err := s.Pool.Exec(ctx, `UPDATE api_keys SET task_verifier = TRUE WHERE id = $1`, id)
	return err
}

// IsTaskVerifierKey reports whether an unrevoked key id may verify tasks.
func (s *Store) IsTaskVerifierKey(ctx context.Context, id uuid.UUID) (bool, error) {
	var ok bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM api_keys WHERE id = $1 AND task_verifier AND revoked_at IS NULL)`, id).Scan(&ok)
	return ok, err
}

func (s *Store) CreateAPIKey(ctx context.Context, id, tenantID uuid.UUID, agentID, name, prefix, hash string) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO api_keys (id, tenant_id, agent_id, name, prefix, key_hash)
		VALUES ($1, $2, $3, $4, $5, $6)`, id, tenantID, agentID, name, prefix, hash)
	return err
}

// TeamMemoryOwner is the agent and tenant that saved memory id, if it belongs
// to team; owners and admins may change it (ADR 0045 memory.edit_any).
func (s *Store) TeamMemoryOwner(ctx context.Context, id, teamID uuid.UUID) (string, uuid.UUID, bool, error) {
	var agentID string
	var tenantID uuid.UUID
	err := s.RLS.QueryRow(ctx, `SELECT agent_id, tenant_id FROM memories WHERE id = $1 AND team_id = $2`, id, teamID).Scan(&agentID, &tenantID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", uuid.Nil, false, nil
	}
	return agentID, tenantID, err == nil, err
}

// SetAPIKeyTeam makes a key act in a team (ADR 0045).
func (s *Store) SetAPIKeyTeam(ctx context.Context, keyID, teamID uuid.UUID) error {
	_, err := s.Pool.Exec(ctx, `UPDATE api_keys SET team_id = $2 WHERE id = $1`, keyID, teamID)
	return err
}

// AgentForAPIKey looks up an active key and records use (at most once a
// minute, to avoid a write per request). keyID is uuid.Nil when there is no
// such key. A tenant-wide key (ADR 0025) has no identity: it returns nil and
// the key's tenant.
func (s *Store) AgentForAPIKey(ctx context.Context, hash string) (a *domain.AgentIdentity, keyID, tenantID uuid.UUID, teamID *uuid.UUID, err error) {
	var id domain.AgentIdentity
	var agentID *string
	// A tenant-wide key joins no identity; COALESCE keeps its NULLs scannable.
	err = s.Pool.QueryRow(ctx, `SELECT k.id, k.tenant_id, i.id, i.user_id,
			COALESCE(i.tenant_id, k.tenant_id), COALESCE(i.created_at, k.created_at), k.team_id
		FROM api_keys k LEFT JOIN agent_identities i ON i.id = k.agent_id
		WHERE k.key_hash = $1 AND k.revoked_at IS NULL`, hash).
		Scan(&keyID, &tenantID, &agentID, &id.UserID, &id.TenantID, &id.CreatedAt, &teamID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, uuid.Nil, uuid.Nil, nil, nil
	}
	if err != nil {
		return nil, uuid.Nil, uuid.Nil, nil, err
	}
	_, _ = s.Pool.Exec(ctx, `UPDATE api_keys SET last_used_at = NOW()
		WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < NOW() - INTERVAL '1 minute')`, keyID)
	if agentID == nil {
		return nil, keyID, tenantID, nil, nil
	}
	id.ID = *agentID
	return &id, keyID, id.TenantID, teamID, nil
}

// CreateTenantKey stores a tenant-wide key (no agent): it acts for any end
// user of the tenant (ADR 0025).
func (s *Store) CreateTenantKey(ctx context.Context, id, tenantID uuid.UUID, name, prefix, hash string) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash)
		VALUES ($1, $2, $3, $4, $5)`, id, tenantID, name, prefix, hash)
	return err
}

func (s *Store) ListTenantKeys(ctx context.Context, tenantID uuid.UUID) ([]APIKey, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id, name, prefix, created_at, last_used_at FROM api_keys
		WHERE tenant_id = $1 AND agent_id IS NULL AND revoked_at IS NULL ORDER BY created_at DESC`, tenantID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (APIKey, error) {
		var k APIKey
		return k, row.Scan(&k.ID, &k.Name, &k.Prefix, &k.CreatedAt, &k.LastUsedAt)
	})
}

// RevokeTenantKey revokes a tenant-wide key and the webhooks it registered.
func (s *Store) RevokeTenantKey(ctx context.Context, id, tenantID uuid.UUID) (bool, error) {
	var n int
	err := s.Pool.QueryRow(ctx, `WITH revoked AS (
			UPDATE api_keys SET revoked_at = NOW()
			WHERE id = $1 AND tenant_id = $2 AND agent_id IS NULL AND revoked_at IS NULL RETURNING id
		), hooks_gone AS (
			DELETE FROM hooks WHERE api_key_id IN (SELECT id FROM revoked)
		)
		SELECT count(*) FROM revoked`, id, tenantID).Scan(&n)
	return n > 0, err
}

func (s *Store) ListAPIKeys(ctx context.Context, agentID string) ([]APIKey, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id, name, prefix, created_at, last_used_at, team_id FROM api_keys
		WHERE agent_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC`, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	keys := []APIKey{}
	for rows.Next() {
		var k APIKey
		if err := rows.Scan(&k.ID, &k.Name, &k.Prefix, &k.CreatedAt, &k.LastUsedAt, &k.TeamID); err != nil {
			return nil, err
		}
		keys = append(keys, k)
	}
	return keys, rows.Err()
}

// RevokeAPIKey revokes a key and, in the same statement, deletes the
// webhooks it registered.
func (s *Store) RevokeAPIKey(ctx context.Context, id uuid.UUID, agentID string) (bool, error) {
	var n int
	err := s.Pool.QueryRow(ctx, `WITH revoked AS (
			UPDATE api_keys SET revoked_at = NOW()
			WHERE id = $1 AND agent_id = $2 AND revoked_at IS NULL RETURNING id
		), hooks_gone AS (
			DELETE FROM hooks WHERE api_key_id IN (SELECT id FROM revoked)
		)
		SELECT count(*) FROM revoked`, id, agentID).Scan(&n)
	return n > 0, err
}

// --- Device-code login ---------------------------------------------------------------

type DeviceCode struct {
	UserCode         string
	ClientName       string
	RequestIP        string
	RequestUserAgent string
	CreatedAt        time.Time
	ExpiresAt        time.Time
	ApprovedAt       *time.Time
	ConsumedAt       *time.Time
	AgentID          *string
	TenantID         *uuid.UUID
	TeamID           *uuid.UUID // the team the key will act in (ADR 0045), when chosen
}

func (s *Store) CreateDeviceCode(ctx context.Context, deviceHash, userCode, clientName, requestIP, requestUserAgent string, expires time.Time) error {
	_, err := s.Pool.Exec(ctx, `DELETE FROM device_codes WHERE expires_at < NOW() - INTERVAL '1 day'`)
	if err != nil {
		return err
	}
	_, err = s.Pool.Exec(ctx, `INSERT INTO device_codes (device_code_hash, user_code, client_name, request_ip, request_user_agent, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6)`, deviceHash, userCode, clientName, requestIP, requestUserAgent, expires)
	return err
}

func (s *Store) DeviceCodeByUserCode(ctx context.Context, userCode string) (*DeviceCode, error) {
	var d DeviceCode
	err := s.Pool.QueryRow(ctx, `SELECT user_code, client_name, request_ip, request_user_agent, created_at, expires_at, approved_at, consumed_at, agent_id, tenant_id
		FROM device_codes WHERE user_code = $1`, userCode).
		Scan(&d.UserCode, &d.ClientName, &d.RequestIP, &d.RequestUserAgent, &d.CreatedAt, &d.ExpiresAt, &d.ApprovedAt, &d.ConsumedAt, &d.AgentID, &d.TenantID)
	return nilIfNoRows(&d, err)
}

// ApproveDeviceCode binds an unexpired, unapproved code to an agent.
func (s *Store) ApproveDeviceCode(ctx context.Context, userCode, agentID string, tenantID uuid.UUID, teamID *uuid.UUID) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `UPDATE device_codes SET approved_at = NOW(), agent_id = $2, tenant_id = $3, team_id = $4
		WHERE user_code = $1 AND approved_at IS NULL AND expires_at > NOW()`, userCode, agentID, tenantID, teamID)
	return tag.RowsAffected() > 0, err
}

// ConsumeDeviceCode atomically marks an approved code as used and returns it,
// so a device code can be exchanged for an API key exactly once.
func (s *Store) ConsumeDeviceCode(ctx context.Context, deviceHash string) (*DeviceCode, error) {
	var d DeviceCode
	err := s.Pool.QueryRow(ctx, `UPDATE device_codes SET consumed_at = NOW()
		WHERE device_code_hash = $1 AND approved_at IS NOT NULL AND consumed_at IS NULL AND expires_at > NOW()
		RETURNING user_code, client_name, expires_at, approved_at, consumed_at, agent_id, tenant_id, team_id`, deviceHash).
		Scan(&d.UserCode, &d.ClientName, &d.ExpiresAt, &d.ApprovedAt, &d.ConsumedAt, &d.AgentID, &d.TenantID, &d.TeamID)
	return nilIfNoRows(&d, err)
}

// DeviceCodeStatus reports why a device code cannot be exchanged yet.
func (s *Store) DeviceCodeStatus(ctx context.Context, deviceHash string) (*DeviceCode, error) {
	var d DeviceCode
	err := s.Pool.QueryRow(ctx, `SELECT user_code, client_name, expires_at, approved_at, consumed_at, agent_id, tenant_id
		FROM device_codes WHERE device_code_hash = $1`, deviceHash).
		Scan(&d.UserCode, &d.ClientName, &d.ExpiresAt, &d.ApprovedAt, &d.ConsumedAt, &d.AgentID, &d.TenantID)
	return nilIfNoRows(&d, err)
}

// --- Memories -----------------------------------------------------------------

const memoryColumns = `id, agent_id, tenant_id, content, memory_type, visibility, created_at, file_id, asset_url,
	COALESCE(document_date, created_at), event_date, session_id, COALESCE(is_atomic, false),
	COALESCE(entity_tags, '{}'), COALESCE(relationship_types, '{}'), COALESCE(access_count, 0),
	COALESCE(confidence, 1.0), COALESCE(last_accessed_at, created_at), metadata, COALESCE(source, ''),
	COALESCE(author_type, ''), project_id, team_id, COALESCE(topics, '{}'), valid_from, valid_until, COALESCE(fact_status, ''), COALESCE(saved_by, ''), COALESCE(importance, 2), COALESCE(importance_reason, 'legacy default'),
    CASE WHEN team_id IS NULL THEN '' ELSE COALESCE((
      SELECT u.email FROM agent_identities ai JOIN users u ON u.id = ai.user_id
      WHERE ai.id = memories.agent_id AND ai.tenant_id = memories.tenant_id
    ), '') END`

func scanMemory(row pgx.Row) (domain.Memory, error) {
	var m domain.Memory
	var memType, vis string
	var meta []byte
	err := row.Scan(&m.ID, &m.AgentID, &m.TenantID, &m.Content, &memType, &vis, &m.CreatedAt, &m.FileID, &m.AssetURL,
		&m.DocumentDate, &m.EventDate, &m.SessionID, &m.IsAtomic, &m.EntityTags, &m.RelationshipTypes,
		&m.AccessCount, &m.Confidence, &m.LastAccessedAt, &meta, &m.Source, &m.AuthorType, &m.ProjectID, &m.TeamID, &m.Topics, &m.ValidFrom, &m.ValidUntil, &m.FactStatus, &m.SavedBy, &m.Importance, &m.ImportanceReason, &m.Author)
	if err != nil {
		return m, err
	}
	m.Scope = "personal"
	if m.TeamID != nil {
		m.Scope = "team"
	}
	m.MemoryType = domain.MemoryType(memType)
	m.Visibility = domain.Visibility(vis)
	if len(meta) > 0 {
		m.Metadata = json.RawMessage(meta)
	}
	return m, nil
}

func collectMemories(rows pgx.Rows, err error) ([]domain.Memory, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []domain.Memory{}
	for rows.Next() {
		m, err := scanMemory(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

type memoryWriter interface {
	Exec(context.Context, string, ...any) (pgconn.CommandTag, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}

func (s *Store) InsertMemory(ctx context.Context, m *domain.Memory) error {
	ctx = memoryScope(ctx, m.TenantID, m.AgentID)
	return insertMemory(ctx, s.RLS, m)
}

func memoryValues(m *domain.Memory) []any {
	if m.Importance == 0 {
		if err := m.SetImportance(nil, false); err != nil {
			m.Importance, m.ImportanceReason = 2, "fact or procedure"
		}
	}
	var meta any
	if len(m.Metadata) > 0 && string(m.Metadata) != "null" {
		meta = []byte(m.Metadata)
	}
	if m.EntityTags == nil {
		m.EntityTags = []string{}
	}
	if m.RelationshipTypes == nil {
		m.RelationshipTypes = []string{}
	}
	return []any{
		m.ID, m.AgentID, m.TenantID, m.Content, string(m.MemoryType), string(m.Visibility), m.CreatedAt,
		m.FileID, m.AssetURL, m.DocumentDate, m.EventDate, m.SessionID, m.IsAtomic, m.EntityTags,
		m.RelationshipTypes, m.AccessCount, m.Confidence, m.LastAccessedAt, meta, nullable(m.Source),
		nullable(m.AuthorType), m.ProjectID, m.TeamID, m.Topics, m.ValidFrom, m.ValidUntil, nullable(m.FactStatus), nullable(m.SavedBy), m.Importance, m.ImportanceReason,
	}
}

func insertMemory(ctx context.Context, db memoryWriter, m *domain.Memory) error {
	_, err := db.Exec(ctx, `INSERT INTO memories (id, agent_id, tenant_id, content, memory_type, visibility,
			created_at, file_id, asset_url, document_date, event_date, session_id, is_atomic, entity_tags,
			relationship_types, access_count, confidence, last_accessed_at, metadata, source, author_type, project_id, team_id, topics, valid_from, valid_until, fact_status, saved_by, importance, importance_reason)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)`, memoryValues(m)...)
	return err
}

func (s *Store) InsertMemories(ctx context.Context, memories []*domain.Memory) error {
	if len(memories) == 0 {
		return nil
	}
	ctx = memoryScope(ctx, memories[0].TenantID, memories[0].AgentID)
	return s.RLS.InsertMemoryRows(ctx, []string{
		"id", "agent_id", "tenant_id", "content", "memory_type", "visibility", "created_at",
		"file_id", "asset_url", "document_date", "event_date", "session_id", "is_atomic", "entity_tags",
		"relationship_types", "access_count", "confidence", "last_accessed_at", "metadata", "source",
		"author_type", "project_id", "team_id", "topics", "valid_from", "valid_until", "fact_status", "saved_by", "importance", "importance_reason",
	}, len(memories), func(i int) []any { return memoryValues(memories[i]) })
}

func (s *Store) CountMemories(ctx context.Context, agentID string, tenantID uuid.UUID) (int, error) {
	ctx = memoryScope(ctx, tenantID, agentID)
	var n int
	err := s.RLS.QueryRow(ctx, `SELECT COUNT(*) FROM memories WHERE agent_id = $1 AND tenant_id=$2`, agentID, tenantID).Scan(&n)
	return n, err
}

func (s *Store) ListMemories(ctx context.Context, agentID string, tenantID uuid.UUID, memType, visibility, project string, limit int, team ...*domain.TeamScope) ([]domain.Memory, error) {
	var teamID *uuid.UUID
	if len(team) > 0 && team[0] != nil {
		teamID = &team[0].ID
	}
	ctx = memoryTeamScope(ctx, tenantID, agentID, teamID)
	args := []any{agentID, tenantID}
	owner := "(agent_id = $1 AND tenant_id = $2)"
	if len(team) > 0 && team[0] != nil { // and what the agent's team shares (ADR 0045)
		owner = "(" + owner + " OR (" + team[0].SharedSQL("", &args) + "))"
	}
	q := `SELECT ` + memoryColumns + ` FROM memories WHERE ` + owner
	if memType != "" {
		args = append(args, memType)
		q += fmt.Sprintf(" AND memory_type = $%d", len(args))
	}
	if visibility != "" {
		args = append(args, visibility)
		q += fmt.Sprintf(" AND visibility = $%d", len(args))
	}
	if project != "" { // this project's and global memories (ADR 0044)
		args = append(args, project)
		q += fmt.Sprintf(" AND (project_id IS NULL OR project_id = $%d)", len(args))
	}
	args = append(args, limit)
	q += fmt.Sprintf(" ORDER BY created_at DESC LIMIT $%d", len(args))
	return collectMemories(s.RLS.Query(ctx, q, args...))
}

// ListRules returns the rules the memory hooks saved for a repo (metadata
// source "memro-hook", repo <repo>), newest first, up to limit.
// With a team scope it also returns the rules the team shares (ADR 0045, #300):
// a rule promoted to the team reaches every member's agents in that project,
// while a member's unpromoted rules stay theirs.
func (s *Store) ListRules(ctx context.Context, agentID string, tenantID uuid.UUID, repo string, limit int, team ...*domain.TeamScope) ([]domain.Memory, error) {
	var teamID *uuid.UUID
	if len(team) > 0 && team[0] != nil {
		teamID = &team[0].ID
	}
	ctx = memoryTeamScope(ctx, tenantID, agentID, teamID)
	args := []any{agentID, tenantID, repo, limit}
	owner := "(agent_id = $1 AND tenant_id = $2)"
	if len(team) > 0 && team[0] != nil {
		owner = "(" + owner + " OR (" + team[0].SharedSQL("", &args) + "))"
	}
	return collectMemories(s.RLS.Query(ctx, `SELECT `+memoryColumns+` FROM memories
		WHERE `+owner+` AND metadata->>'source' = 'memro-hook' AND metadata->>'repo' = $3
		ORDER BY created_at DESC LIMIT $4`, args...))
}

var ErrSkillLimit = errors.New("skill limit reached")
var ErrSkillChanged = errors.New("private skill changed during save")

// SaveSkill serializes an owner's uploads. Never archive a version promoted
// while the request was in flight, or leave two private versions on a race.
func (s *Store) SaveSkill(ctx context.Context, m *domain.Memory, name string, limit int, replacing bool) error {
	ctx = memoryScope(ctx, m.TenantID, m.AgentID)
	return pgx.BeginFunc(ctx, s.RLS, func(tx pgx.Tx) error {
		if err := lockShareOwner(ctx, tx, m.AgentID, m.TenantID); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT id FROM memories
            WHERE tenant_id=$1 AND agent_id=$2 AND team_id IS NULL
              AND metadata->>'source'=$3 AND metadata->'skill'->>'name'=$4
            ORDER BY id FOR UPDATE`, m.TenantID, m.AgentID, domain.SkillSource, name)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
		if err != nil {
			return err
		}
		// Quota was checked without holding a database connection. If the
		// private copy was promoted or removed, a zero-growth check no
		// longer covers this write. Retry with a fresh inventory.
		if replacing && len(ids) == 0 {
			return ErrSkillChanged
		}
		now := time.Now().UTC()
		m.CreatedAt, m.DocumentDate, m.LastAccessedAt = now, now, now
		for _, id := range ids {
			row, _, err := archiveMemory(ctx, tx, id, m.AgentID, m.TenantID, m.AgentID, "a newer version of the skill")
			if err != nil {
				return err
			}
			if row == nil {
				return ErrSkillChanged
			}
		}
		var count int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM memories WHERE tenant_id=$1 AND agent_id=$2 AND metadata->>'source'=$3`, m.TenantID, m.AgentID, domain.SkillSource).Scan(&count); err != nil {
			return err
		}
		if count >= limit {
			return ErrSkillLimit
		}
		return insertMemory(ctx, tx, m)
	})
}

type SkillCursor struct {
	CreatedAt time.Time
	ID        uuid.UUID
}

// ListSkills returns the skills an agent saved (domain.SkillSource), and those
// its team shares, newest first, up to limit.
func (s *Store) ListSkills(ctx context.Context, agentID string, tenantID uuid.UUID, team *domain.TeamScope, limit int, before *SkillCursor) ([]domain.Memory, error) {
	args := []any{agentID, tenantID, domain.SkillSource}
	var teamID *uuid.UUID
	owner := "(memories.agent_id = $1 AND memories.tenant_id = $2)"
	if team != nil {
		teamID = &team.ID
		owner = "(" + owner + " OR (" + team.SharedSQL("memories.", &args) + "))"
	}
	if before != nil {
		args = append(args, before.CreatedAt, before.ID)
		owner += fmt.Sprintf(" AND (memories.created_at, memories.id) < ($%d, $%d)", len(args)-1, len(args))
	}
	args = append(args, limit)
	ctx = memoryTeamScope(ctx, tenantID, agentID, teamID)
	return collectMemories(s.RLS.Query(ctx, `SELECT `+memoryColumns+` FROM memories
		WHERE `+owner+` AND metadata->>'source' = $3
		ORDER BY created_at DESC, id DESC LIMIT $`+fmt.Sprint(len(args)), args...))
}

// ListMemoriesAsOf returns what the agent knew at asOf: memories created by
// then that were still live, whether they are live now or were archived (by a
// delete or an update) later. Purged memories are gone from both tables.
// shortcut: a memory archived and later restored counts as known while it was archived; track restores if that matters.
func (s *Store) ListMemoriesAsOf(ctx context.Context, agentID string, tenantID uuid.UUID, memType, visibility, project string, asOf time.Time, limit int) ([]domain.Memory, error) {
	ctx = memoryScope(ctx, tenantID, agentID)
	q := `SELECT ` + memoryColumns + ` FROM (
		SELECT * FROM memories WHERE agent_id = $1 AND tenant_id = $2 AND created_at <= $3
		UNION ALL
		SELECT (jsonb_populate_record(NULL::memories, a.memory)).* FROM memory_archive a
		WHERE a.agent_id = $1 AND a.tenant_id = $2 AND a.archived_at > $3 AND (a.memory->>'created_at')::timestamptz <= $3
	) memories WHERE TRUE`
	args := []any{agentID, tenantID, asOf}
	if memType != "" {
		args = append(args, memType)
		q += fmt.Sprintf(" AND memory_type = $%d", len(args))
	}
	if visibility != "" {
		args = append(args, visibility)
		q += fmt.Sprintf(" AND visibility = $%d", len(args))
	}
	if project != "" { // this project's and global memories (ADR 0044)
		args = append(args, project)
		q += fmt.Sprintf(" AND (project_id IS NULL OR project_id = $%d)", len(args))
	}
	args = append(args, limit)
	q += fmt.Sprintf(" ORDER BY created_at DESC LIMIT $%d", len(args))
	return collectMemories(s.RLS.Query(ctx, q, args...))
}

func (s *Store) AllMemories(ctx context.Context, agentID string, tenantID uuid.UUID) ([]domain.Memory, error) {
	ctx = memoryScope(ctx, tenantID, agentID)
	return collectMemories(s.RLS.Query(ctx, `SELECT `+memoryColumns+` FROM memories
		WHERE agent_id = $1 AND tenant_id = $2 ORDER BY created_at DESC`, agentID, tenantID))
}

func (s *Store) GetMemory(ctx context.Context, id uuid.UUID, agentID string, tenantID uuid.UUID) (*domain.Memory, error) {
	ctx = memoryScope(ctx, tenantID, agentID)
	m, err := scanMemory(s.RLS.QueryRow(ctx, `SELECT `+memoryColumns+` FROM memories
		WHERE id = $1 AND agent_id = $2 AND tenant_id = $3`, id, agentID, tenantID))
	return nilIfNoRows(&m, err)
}

// DeleteMemory deletes a memory and returns the file it was made from, if any.
func (s *Store) DeleteMemory(ctx context.Context, id uuid.UUID, agentID string, tenantID uuid.UUID) (bool, *uuid.UUID, error) {
	ctx = memoryScope(ctx, tenantID, agentID)
	var fileID *uuid.UUID
	err := s.RLS.QueryRow(ctx, `DELETE FROM memories WHERE id = $1 AND agent_id = $2 AND tenant_id = $3 RETURNING file_id`,
		id, agentID, tenantID).Scan(&fileID)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil, nil
	}
	return err == nil, fileID, err
}

// --- Embeddings ---------------------------------------------------------------

func (s *Store) UpsertEmbedding(ctx context.Context, memoryID uuid.UUID, tenantID uuid.UUID, agentID, model string, vec []float32) error {
	ctx = memoryScope(ctx, tenantID, agentID)
	// Match the identity deletion cascade's lock order before taking the
	// memory FK. The revision trigger updates this owner after the insert.
	// KEY SHARE permits revision updates but waits for a concurrent delete,
	// so a job whose owner disappeared becomes a no-op.
	_, err := s.RLS.Exec(ctx, `INSERT INTO memory_embeddings (memory_id, tenant_id, agent_id, model, dims, embedding)
		SELECT m.id, m.tenant_id, m.agent_id, $4, $5, $6
		FROM memories m JOIN agent_identities a ON a.id=m.agent_id AND a.tenant_id=m.tenant_id
		WHERE m.id=$1 AND m.tenant_id=$2 AND m.agent_id=$3
		FOR KEY SHARE OF a
		ON CONFLICT (memory_id, model) DO UPDATE SET dims = EXCLUDED.dims,
			embedding = EXCLUDED.embedding, created_at = NOW()`,
		memoryID, tenantID, agentID, model, len(vec), pgvector.NewVector(vec))
	return err
}

type PendingEmbedding struct {
	MemoryID uuid.UUID
	AgentID  string
	TenantID uuid.UUID
	Content  string
}

// MemoriesNeedingEmbedding returns memories with no embedding for the
// current model, e.g. after a model change or a failed embedding call.
func (s *Store) MemoriesNeedingEmbedding(ctx context.Context, model string, limit int) ([]PendingEmbedding, error) {
	return s.MemoriesNeedingEmbeddingAfter(ctx, model, nil, limit)
}

// MemoriesNeedingEmbeddingAfter walks the primary keys in the same order on
// both sides. Only fetch full memory bodies for the bounded set of missing
// IDs. A nil cursor includes the first row even if it has the zero UUID.
func (s *Store) MemoriesNeedingEmbeddingAfter(ctx context.Context, model string, after *uuid.UUID, limit int) ([]PendingEmbedding, error) {
	ctx = systemMemoryScope(ctx, "embedding backfill across all memory owners")
	rows, err := s.RLS.Query(ctx, `WITH missing AS MATERIALIZED (
		SELECT m.id FROM (
			SELECT id FROM memories WHERE id >= COALESCE($3::uuid, '00000000-0000-0000-0000-000000000000')
			AND id IS DISTINCT FROM $3 ORDER BY id
		) m LEFT JOIN (
			SELECT memory_id FROM memory_embeddings WHERE model=$1
			AND memory_id >= COALESCE($3::uuid, '00000000-0000-0000-0000-000000000000') ORDER BY memory_id
		) e ON e.memory_id=m.id
		WHERE e.memory_id IS NULL ORDER BY m.id LIMIT $2
	)
	SELECT m.id,m.agent_id,m.tenant_id,m.content FROM missing s
	CROSS JOIN LATERAL (SELECT id,agent_id,tenant_id,content FROM memories WHERE id=s.id LIMIT 1) m
	ORDER BY m.id`, model, limit, after)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PendingEmbedding
	for rows.Next() {
		var p PendingEmbedding
		if err := rows.Scan(&p.MemoryID, &p.AgentID, &p.TenantID, &p.Content); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// --- Files ----------------------------------------------------------------------

type File struct {
	ID            uuid.UUID
	AgentID       string
	TenantID      uuid.UUID
	FileName      string
	FileType      string
	FilePath      string
	FileSize      int64
	MimeType      string
	ExtractedText *string
}

// FileBytes is the total size of an agent's stored files.
func (s *Store) FileBytes(ctx context.Context, agentID string) (int64, error) {
	var n int64
	err := s.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(file_size), 0) FROM files WHERE agent_id = $1`, agentID).Scan(&n)
	return n, err
}

func (s *Store) InsertFile(ctx context.Context, f *File) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO files (id, agent_id, tenant_id, file_name, file_type, file_path, file_size, mime_type, extracted_text)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
		f.ID, f.AgentID, f.TenantID, f.FileName, f.FileType, f.FilePath, f.FileSize, f.MimeType, f.ExtractedText)
	return err
}

// DeleteOrphanFile removes a file record no memory refers to any more and
// returns its path ("" if the file is still in use or already gone).
func (s *Store) DeleteOrphanFile(ctx context.Context, fileID uuid.UUID, agentID string, tenantID uuid.UUID) (string, error) {
	ctx = memoryScope(ctx, tenantID, agentID)
	var path string
	err := s.RLS.QueryRow(ctx, `DELETE FROM files f WHERE f.id = $1 AND f.agent_id = $2 AND f.tenant_id=$3
		AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.file_id = f.id)
		AND NOT EXISTS (SELECT 1 FROM memory_archive a WHERE a.memory->>'file_id' = f.id::text) RETURNING f.file_path`, fileID, agentID, tenantID).Scan(&path)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return path, err
}

// DeleteFilesForAgent removes an agent's file records and returns their
// paths so the caller can delete them from storage.
func (s *Store) DeleteFilesForAgent(ctx context.Context, agentID string) ([]string, error) {
	rows, err := s.Pool.Query(ctx, `DELETE FROM files WHERE agent_id = $1 RETURNING file_path`, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var paths []string
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			return nil, err
		}
		paths = append(paths, p)
	}
	return paths, rows.Err()
}

func (s *Store) GetFile(ctx context.Context, id uuid.UUID) (*File, error) {
	var f File
	err := s.Pool.QueryRow(ctx, `SELECT id, agent_id, tenant_id, file_name, file_type, file_path, file_size, mime_type, extracted_text
		FROM files WHERE id = $1`, id).
		Scan(&f.ID, &f.AgentID, &f.TenantID, &f.FileName, &f.FileType, &f.FilePath, &f.FileSize, &f.MimeType, &f.ExtractedText)
	return nilIfNoRows(&f, err)
}

func (s *Store) GetFileForAgent(ctx context.Context, id uuid.UUID, agentID string, tenantID uuid.UUID) (*File, error) {
	var f File
	err := s.Pool.QueryRow(ctx, `SELECT id, agent_id, tenant_id, file_name, file_type, file_path, file_size, mime_type, extracted_text
		FROM files WHERE id = $1 AND agent_id = $2 AND tenant_id = $3`, id, agentID, tenantID).
		Scan(&f.ID, &f.AgentID, &f.TenantID, &f.FileName, &f.FileType, &f.FilePath, &f.FileSize, &f.MimeType, &f.ExtractedText)
	return nilIfNoRows(&f, err)
}

// --- Tenants ----------------------------------------------------------------------

// IsPlatformAdmin reports whether a user is Memro staff (platform_admins).
func (s *Store) IsPlatformAdmin(ctx context.Context, userID uuid.UUID) (bool, error) {
	var ok bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM platform_admins WHERE user_id = $1)`, userID).Scan(&ok)
	return ok, err
}

func (s *Store) CreateTenant(ctx context.Context, t *domain.Tenant) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO tenants (id, name, domain, created_at, updated_at) VALUES ($1,$2,$3,$4,$5)`,
		t.ID, t.Name, t.Domain, t.CreatedAt, t.UpdatedAt)
	return err
}

func (s *Store) GetTenant(ctx context.Context, id uuid.UUID) (*domain.Tenant, error) {
	var t domain.Tenant
	err := s.Pool.QueryRow(ctx, `SELECT id, name, domain, created_at, updated_at FROM tenants WHERE id = $1`, id).
		Scan(&t.ID, &t.Name, &t.Domain, &t.CreatedAt, &t.UpdatedAt)
	return nilIfNoRows(&t, err)
}

func (s *Store) TenantUsage(ctx context.Context, tenantID uuid.UUID, metric string, since time.Time) (int64, error) {
	var total int64
	err := s.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(metric_value), 0)::BIGINT FROM tenant_usage
		WHERE tenant_id = $1 AND metric_name = $2 AND recorded_at >= $3`, tenantID, metric, since).Scan(&total)
	return total, err
}

func (s *Store) RecordTenantUsage(ctx context.Context, tenantID uuid.UUID, metric string, value int64) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO tenant_usage (tenant_id, metric_name, metric_value) VALUES ($1, $2, $3)`,
		tenantID, metric, value)
	return err
}

// --- Hooks ------------------------------------------------------------------------

// Hooks belong to the agent that registered them and only fire for its own
// memories.
// RegisterHook adds a webhook. apiKeyID is the key that registered it (nil
// for a session or signature); revoking that key deletes the hook. Registering
// an existing hook with a session or signature makes it outlive the key.
func (s *Store) RegisterHook(ctx context.Context, tenantID uuid.UUID, agentID string, apiKeyID *uuid.UUID, eventType, url string) error {
	_, err := s.Pool.Exec(ctx, `INSERT INTO hooks (tenant_id, agent_id, event_type, url, api_key_id) VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (agent_id, event_type, url) DO UPDATE SET api_key_id = NULL WHERE EXCLUDED.api_key_id IS NULL`,
		tenantID, agentID, eventType, url, apiKeyID)
	return err
}

func (s *Store) DeleteHook(ctx context.Context, agentID, eventType, url string) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `DELETE FROM hooks WHERE agent_id = $1 AND event_type = $2 AND url = $3`, agentID, eventType, url)
	return tag.RowsAffected() > 0, err
}

func (s *Store) GetHooks(ctx context.Context, agentID, eventType string) ([]string, error) {
	rows, err := s.Pool.Query(ctx, `SELECT url FROM hooks WHERE agent_id = $1 AND event_type = $2 ORDER BY created_at`, agentID, eventType)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	urls := []string{}
	for rows.Next() {
		var u string
		if err := rows.Scan(&u); err != nil {
			return nil, err
		}
		urls = append(urls, u)
	}
	return urls, rows.Err()
}

// --- Audit log ----------------------------------------------------------------------

func (s *Store) Audit(ctx context.Context, agentID string, tenantID uuid.UUID, action string, resourceID, ip *string) error {
	return s.Record(ctx, AuditRecord{AgentID: agentID, TenantID: tenantID, Action: action, ResourceID: resourceID, IP: ip})
}

// AuditRecord is one audit_log row (ADR 0032): who acted and through what,
// on which resource, the memory's content before and after, and why.
type AuditRecord struct {
	AgentID    string
	TenantID   uuid.UUID
	Action     string
	ResourceID *string
	IP         *string
	ActorType  string // agent, user, system, llm
	Source     string // mcp, dashboard, api, import:pdf, connector:slack, evolve…
	Before     any    // marshalled to JSONB; nil for none
	After      any
	Reason     string
	RequestID  string
	Trust      string // person, declared, authenticated, isolated (ADR 0055)
}

const auditInsert = `INSERT INTO audit_log (agent_id, tenant_id, action, resource_id, ip_addr, actor_type, source,
		before, after, reason, request_id, trust)
	VALUES ($1,$2,$3,$4,$5,NULLIF($6,''),NULLIF($7,''),$8,$9,NULLIF($10,''),NULLIF($11,''),NULLIF($12,''))`

func (r AuditRecord) args() []any {
	js := func(v any) any {
		if v == nil {
			return nil
		}
		b, _ := json.Marshal(v)
		return b
	}
	return []any{r.AgentID, r.TenantID, r.Action, r.ResourceID, r.IP, r.ActorType, r.Source,
		js(r.Before), js(r.After), r.Reason, r.RequestID, r.Trust}
}

func (s *Store) Record(ctx context.Context, r AuditRecord) error {
	_, err := s.Pool.Exec(ctx, auditInsert, r.args()...)
	return err
}

// RecordMany writes several audit rows in one round trip (a batch of memories).
func (s *Store) RecordMany(ctx context.Context, recs []AuditRecord) error {
	if len(recs) == 0 {
		return nil
	}
	b := &pgx.Batch{}
	for _, r := range recs {
		b.Queue(auditInsert, r.args()...)
	}
	return s.Pool.SendBatch(ctx, b).Close()
}

// ArchiveMemory moves one of the agent's memories into memory_archive, so it
// leaves every search and listing but can be restored. It returns the archived
// row and the memory's file, if any.
func (s *Store) ArchiveMemory(ctx context.Context, id uuid.UUID, agentID string, tenantID uuid.UUID, archivedBy, reason string) (json.RawMessage, *uuid.UUID, error) {
	ctx = memoryScope(ctx, tenantID, agentID)
	return archiveMemory(ctx, s.RLS, id, agentID, tenantID, archivedBy, reason)
}

func archiveMemory(ctx context.Context, db memoryWriter, id uuid.UUID, agentID string, tenantID uuid.UUID, archivedBy, reason string) (json.RawMessage, *uuid.UUID, error) {
	// Serialize competing archives on the live row. Delete only after saving
	// it, so an ID collision with another owner leaves both rows untouched.
	var row json.RawMessage
	var fileID *uuid.UUID
	err := db.QueryRow(ctx, `WITH source AS (
			SELECT * FROM memories WHERE id=$1 AND agent_id=$2 AND tenant_id=$3 FOR UPDATE
		), saved AS (
			INSERT INTO memory_archive (id, tenant_id, agent_id, memory, archived_by, reason)
			SELECT s.id, s.tenant_id, s.agent_id, to_jsonb(s), $5, NULLIF($4,'') FROM source s
			ON CONFLICT (id) DO UPDATE SET memory = EXCLUDED.memory, archived_at = NOW(),
				archived_by = EXCLUDED.archived_by, reason = EXCLUDED.reason
			WHERE memory_archive.tenant_id = EXCLUDED.tenant_id AND memory_archive.agent_id = EXCLUDED.agent_id
			RETURNING id, memory
		)
		DELETE FROM memories m USING saved
		WHERE m.id=saved.id AND m.agent_id=$2 AND m.tenant_id=$3
		RETURNING saved.memory, m.file_id`, id, agentID, tenantID, reason, archivedBy).Scan(&row, &fileID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	return row, fileID, nil
}

// ReplaceMemory makes the correction and the archive visible together.
// Only the owner of the live row can win. Rollback restores the old memory,
// its embedding and its edges if inserting the replacement fails.
func (s *Store) ReplaceMemory(ctx context.Context, id uuid.UUID, m *domain.Memory, reason string) (bool, error) {
	if id == m.ID {
		return false, errors.New("replacement needs a new memory id")
	}
	ctx = memoryScope(ctx, m.TenantID, m.AgentID)
	err := pgx.BeginFunc(ctx, s.RLS, func(tx pgx.Tx) error {
		if err := lockShareOwner(ctx, tx, m.AgentID, m.TenantID); err != nil {
			return err
		}
		old, _, err := archiveMemory(ctx, tx, id, m.AgentID, m.TenantID, m.AgentID, reason)
		if err != nil {
			return err
		}
		if old == nil {
			return pgx.ErrNoRows
		}
		// The deleted row is authoritative even if an undo raced this
		// correction after the API loaded the original memory.
		var assignment struct {
			Team  *uuid.UUID `json:"team_id"`
			Batch *uuid.UUID `json:"team_share_batch"`
		}
		if err := json.Unmarshal(old, &assignment); err != nil {
			return err
		}
		m.TeamID = assignment.Team
		if m.IsSkill() {
			// An approved skill version never authorizes an edited version.
			m.TeamID = nil
		}
		if err := insertMemory(ctx, tx, m); err != nil {
			return err
		}
		if m.TeamID != nil && assignment.Batch != nil {
			_, err = tx.Exec(ctx, "UPDATE memories SET team_share_batch=$2 WHERE id=$1", m.ID, assignment.Batch)
		}
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// RestoreMemory puts an archived memory back. It returns the restored memory,
// or nil when the agent has no such archived memory.
func (s *Store) RestoreMemory(ctx context.Context, id uuid.UUID, agentID string, tenantID uuid.UUID) (*domain.Memory, error) {
	ctx = memoryScope(ctx, tenantID, agentID)
	tx, err := s.RLS.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if err := lockShareOwner(ctx, tx, agentID, tenantID); err != nil {
		return nil, err
	}
	var row json.RawMessage
	var archivedBy string
	err = tx.QueryRow(ctx, `SELECT memory, COALESCE(archived_by, '') FROM memory_archive
		WHERE id = $1 AND agent_id = $2 AND tenant_id = $3 FOR UPDATE`, id, agentID, tenantID).Scan(&row, &archivedBy)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	// A team owner or admin may archive a teammate's memory, but the memory's
	// owner cannot undo that moderation action.
	if archivedBy != agentID {
		return nil, nil
	}
	var m domain.Memory
	if err := json.Unmarshal(row, &m); err != nil {
		return nil, err
	}
	if m.TeamID != nil {
		var member bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (
			SELECT 1 FROM tenant_members tm
			JOIN agent_identities ai ON ai.user_id=tm.user_id
			WHERE tm.tenant_id=$1 AND ai.id=$2 AND ai.tenant_id=$3
		)`, *m.TeamID, agentID, tenantID).Scan(&member); err != nil {
			return nil, err
		}
		if !member {
			m.TeamID = nil
			row, err = json.Marshal(&m)
			if err != nil {
				return nil, err
			}
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM memory_archive WHERE id=$1 AND agent_id=$2 AND tenant_id=$3`, id, agentID, tenantID); err != nil {
		return nil, err
	}
	// The row is put back column for column; columns added later get their defaults.
	if _, err := tx.Exec(ctx, `INSERT INTO memories SELECT * FROM jsonb_populate_record(NULL::memories, '{"importance":2,"importance_reason":"legacy default"}'::jsonb || $1::jsonb)`, row); err != nil {
		return nil, err
	}
	return &m, tx.Commit(ctx)
}

// PurgeMemory removes a memory for good: from memories and the archive, and
// it empties the content kept in its audit rows. The audit rows themselves
// stay, so the history shows that something was purged.
func (s *Store) PurgeMemory(ctx context.Context, id uuid.UUID, agentID string, tenantID uuid.UUID) (bool, *uuid.UUID, error) {
	ctx = memoryScope(ctx, tenantID, agentID)
	tx, err := s.RLS.Begin(ctx)
	if err != nil {
		return false, nil, err
	}
	defer tx.Rollback(ctx)
	var fileID *uuid.UUID
	n := 0
	err = tx.QueryRow(ctx, `DELETE FROM memories WHERE id = $1 AND agent_id = $2 AND tenant_id = $3 RETURNING file_id`,
		id, agentID, tenantID).Scan(&fileID)
	if err == nil {
		n++
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return false, nil, err
	}
	var archivedFile *uuid.UUID
	err = tx.QueryRow(ctx, `DELETE FROM memory_archive WHERE id = $1 AND agent_id = $2 AND tenant_id = $3
		RETURNING (memory->>'file_id')::uuid`, id, agentID, tenantID).Scan(&archivedFile)
	if err == nil {
		n++
		if fileID == nil {
			fileID = archivedFile
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return false, nil, err
	}
	if n == 0 {
		return false, nil, nil
	}
	if _, err := tx.Exec(ctx, `UPDATE audit_log SET before = NULL, after = NULL
		WHERE resource_id = $1 AND tenant_id = $2`, id.String(), tenantID); err != nil {
		return false, nil, err
	}
	return true, fileID, tx.Commit(ctx)
}

// HistoryEntry is one change to a memory, from audit_log.
type HistoryEntry struct {
	At        time.Time       `json:"at"`
	Action    string          `json:"action"`
	ActorType string          `json:"actor_type,omitempty"`
	ActorID   string          `json:"actor_id"`
	Source    string          `json:"source,omitempty"`
	Before    json.RawMessage `json:"before,omitempty"`
	After     json.RawMessage `json:"after,omitempty"`
	Reason    string          `json:"reason,omitempty"`
}

// MemoryHistory returns the audited changes to one of the agent's memories,
// oldest first, and whether it is currently archived.
func (s *Store) MemoryHistory(ctx context.Context, id uuid.UUID, agentID string, tenantID uuid.UUID) ([]HistoryEntry, bool, error) {
	rows, err := s.Pool.Query(ctx, `SELECT created_at, action, COALESCE(actor_type,''), agent_id, COALESCE(source,''),
			before, after, COALESCE(reason,'')
		FROM audit_log WHERE resource_id = $1 AND tenant_id = $2 AND agent_id = $3 ORDER BY created_at, id`,
		id.String(), tenantID, agentID)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	out := []HistoryEntry{}
	for rows.Next() {
		var h HistoryEntry
		if err := rows.Scan(&h.At, &h.Action, &h.ActorType, &h.ActorID, &h.Source, &h.Before, &h.After, &h.Reason); err != nil {
			return nil, false, err
		}
		out = append(out, h)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	var archived bool
	ctx = memoryScope(ctx, tenantID, agentID)
	err = s.RLS.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM memory_archive WHERE id = $1 AND agent_id = $2 AND tenant_id = $3)`,
		id, agentID, tenantID).Scan(&archived)
	return out, archived, err
}

type AuditEntry struct {
	CreatedAt  time.Time
	Action     string
	ResourceID string
}

func (s *Store) AuditByResource(ctx context.Context, resourceID string) ([]AuditEntry, error) {
	rows, err := s.Pool.Query(ctx, `SELECT created_at, action, COALESCE(resource_id, '') FROM audit_log
		WHERE resource_id = $1 ORDER BY created_at ASC`, resourceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []AuditEntry
	for rows.Next() {
		var e AuditEntry
		if err := rows.Scan(&e.CreatedAt, &e.Action, &e.ResourceID); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// ActionCountsToday counts today's audit actions for an agent.
func (s *Store) ActionCountsToday(ctx context.Context, agentID string) (map[string]int64, error) {
	rows, err := s.Pool.Query(ctx, `SELECT action, COUNT(*) FROM audit_log
		WHERE agent_id = $1 AND created_at > CURRENT_DATE GROUP BY action`, agentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]int64{}
	for rows.Next() {
		var a string
		var n int64
		if err := rows.Scan(&a, &n); err != nil {
			return nil, err
		}
		out[a] = n
	}
	return out, rows.Err()
}

// --- Relations ------------------------------------------------------------------------

// RelationsTouching returns only edges within the caller's authorized set.
// An edge may survive after one of the notes is no longer shared.
func (s *Store) RelationsTouching(ctx context.Context, ids []uuid.UUID) ([]domain.Relation, error) {
	rows, err := s.Pool.Query(ctx, `SELECT source_memory_id, target_memory_id, relation_type, COALESCE(confidence, 1.0)::REAL
		FROM memory_relations WHERE source_memory_id = ANY($1) AND target_memory_id = ANY($1)`, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []domain.Relation
	for rows.Next() {
		var r domain.Relation
		var t string
		if err := rows.Scan(&r.From, &r.To, &t, &r.Confidence); err != nil {
			return nil, err
		}
		r.Type = domain.RelationType(t)
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) CountRelationsCreatedBy(ctx context.Context, agentID string, relType string) (int64, error) {
	q := `SELECT COUNT(*) FROM memory_relations WHERE created_by = $1`
	args := []any{agentID}
	if relType != "" {
		q += ` AND relation_type = $2`
		args = append(args, relType)
	}
	var n int64
	err := s.Pool.QueryRow(ctx, q, args...).Scan(&n)
	return n, err
}

func nilIfNoRows[T any](v *T, err error) (*T, error) {
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return v, nil
}

// ImportedMemories returns prior receipts within this owner, including
// archived IDs. Never return archived content or resurrect a deletion.
func (s *Store) ImportedMemories(ctx context.Context, agent string, tenant uuid.UUID, ids []uuid.UUID) (map[uuid.UUID]*domain.Memory, error) {
	ctx = memoryScope(ctx, tenant, agent)
	live, err := collectMemories(s.RLS.Query(ctx, `SELECT `+memoryColumns+` FROM memories
        WHERE agent_id=$1 AND tenant_id=$2 AND id=ANY($3)`, agent, tenant, ids))
	if err != nil {
		return nil, err
	}
	found := make(map[uuid.UUID]*domain.Memory)
	for i := range live {
		found[live[i].ID] = &live[i]
	}
	rows, err := s.RLS.Query(ctx, `SELECT id FROM memory_archive WHERE agent_id=$1 AND tenant_id=$2 AND id=ANY($3)`, agent, tenant, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id uuid.UUID
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		found[id] = &domain.Memory{ID: id}
	}
	return found, rows.Err()
}

// COPY is atomic. If another machine won the insert after our receipt
// check, remove exactly those IDs and retry only the still-new subset.
func (s *Store) InsertImportedMemories(ctx context.Context, pending []*domain.Memory) ([]*domain.Memory, error) {
	for len(pending) > 0 {
		err := s.InsertMemories(ctx, pending)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "23505" {
			return pending, err
		}
		ids := make([]uuid.UUID, len(pending))
		for i, m := range pending {
			ids[i] = m.ID
		}
		known, lookupErr := s.ImportedMemories(ctx, pending[0].AgentID, pending[0].TenantID, ids)
		if lookupErr != nil {
			return nil, lookupErr
		}
		if len(known) == 0 {
			return nil, err
		}
		rest := pending[:0]
		for _, m := range pending {
			if prior := known[m.ID]; prior != nil {
				// The ordered receipt slice references the same candidates,
				// including duplicate IDs within the request.
				*m = *prior
			} else {
				rest = append(rest, m)
			}
		}
		pending = rest
	}
	return nil, nil
}
