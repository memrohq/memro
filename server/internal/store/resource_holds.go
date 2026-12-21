package store

import (
	"context"
	"time"
)

// Holder is one current holder of a resource (ADR 0047): the exclusive lease,
// or a shared or advisory hold.
type Holder struct {
	AgentID string `json:"agent_id"`
	Session string `json:"session"`
	Mode    string `json:"mode"` // exclusive | shared | advisory
	Intent  string `json:"intent,omitempty"`
}

// ResourceHolders lists who holds resource exactly, newest first.
// shortcut: holds match the exact name only (ports, databases, deploys are leaf
// names); widen to the folder rules of leases if holds are used on folders.
func (s *Store) ResourceHolders(ctx context.Context, scopeKey, resource string) ([]Holder, error) {
	resource = NormalizeResource(resource)
	rows, err := s.Pool.Query(ctx, `
		SELECT holder_agent_id, holder_session, 'exclusive', intent, created_at FROM coordination_leases
		WHERE scope_key = $1 AND resource = $2 AND released_at IS NULL AND expires_at > NOW()
		UNION ALL
		SELECT agent_id, session, mode, intent, created_at FROM coordination_intents
		WHERE scope_key = $1 AND resource = $2 AND mode IS NOT NULL AND expires_at > NOW()
		ORDER BY 5 DESC`, scopeKey, resource)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Holder
	for rows.Next() {
		var h Holder
		var at time.Time
		if err := rows.Scan(&h.AgentID, &h.Session, &h.Mode, &h.Intent, &at); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

// SharedHolds lists the shared holds on resource: all an exclusive claim must
// check before the lease (one lookup on a small partial index).
func (s *Store) SharedHolds(ctx context.Context, scopeKey, resource string) ([]Holder, error) {
	rows, err := s.Pool.Query(ctx, `SELECT agent_id, session, mode, intent FROM coordination_intents
		WHERE scope_key = $1 AND resource = $2 AND mode = 'shared' AND expires_at > NOW()`, scopeKey, NormalizeResource(resource))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Holder
	for rows.Next() {
		var h Holder
		if err := rows.Scan(&h.AgentID, &h.Session, &h.Mode, &h.Intent); err != nil {
			return nil, err
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

// HoldResource records a shared or advisory hold, replacing the caller's own.
func (s *Store) HoldResource(ctx context.Context, scopeKey, resource, agentID, sessionID, mode, intent string, ttl time.Duration) error {
	resource, sessionID, ttl = NormalizeResource(resource), sessionOrDefault(sessionID), clampTTL(ttl)
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `DELETE FROM coordination_intents
		WHERE scope_key = $1 AND resource = $2 AND agent_id = $3 AND session = $4 AND mode IS NOT NULL`,
		scopeKey, resource, agentID, sessionID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO coordination_intents (id, scope_key, resource, agent_id, session, intent, created_at, expires_at, mode)
		VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, NOW(), NOW() + $6, $7)`,
		scopeKey, resource, agentID, sessionID, intent, ttl, mode); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// ReleaseHold drops the caller's shared or advisory hold; it reports whether there was one.
func (s *Store) ReleaseHold(ctx context.Context, scopeKey, resource, agentID, sessionID string) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `DELETE FROM coordination_intents
		WHERE scope_key = $1 AND resource = $2 AND agent_id = $3 AND session = $4 AND mode IS NOT NULL`,
		scopeKey, NormalizeResource(resource), agentID, sessionOrDefault(sessionID))
	return tag.RowsAffected() > 0, err
}
