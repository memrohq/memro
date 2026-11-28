package store

import (
	"context"
	"time"
)

// CoordinationEvent is one moment a hook logged: an agent refused, made to
// wait, warned about another worktree, or stopped from wiping a checkout.
type CoordinationEvent struct {
	ID       int64     `json:"id"`
	Session  string    `json:"session"`
	Tool     string    `json:"tool"`
	Outcome  string    `json:"outcome"`
	Resource string    `json:"resource,omitempty"`
	Holder   string    `json:"holder,omitempty"`
	Detail   string    `json:"detail,omitempty"`
	At       time.Time `json:"t"`
}

// AddCoordinationEvents records events reported by an agent's hooks.
func (s *Store) AddCoordinationEvents(ctx context.Context, scopeKey, agentID string, events []CoordinationEvent) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for _, e := range events {
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_events
			(scope_key, agent_id, session, tool, outcome, resource, holder, detail)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
			scopeKey, agentID, sessionOrDefault(e.Session), e.Tool, e.Outcome, NormalizeResource(e.Resource), e.Holder, e.Detail); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// CoordinationEvents lists a scope's events since a time, newest first.
func (s *Store) CoordinationEvents(ctx context.Context, scopeKey string, since time.Time, limit int) ([]CoordinationEvent, error) {
	rows, err := s.Pool.Query(ctx, `SELECT id, session, tool, outcome, resource, holder, detail, created_at
		FROM coordination_events WHERE scope_key = $1 AND created_at >= $2
		ORDER BY created_at DESC, id DESC LIMIT $3`, scopeKey, since, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := []CoordinationEvent{}
	for rows.Next() {
		var e CoordinationEvent
		if err := rows.Scan(&e.ID, &e.Session, &e.Tool, &e.Outcome, &e.Resource, &e.Holder, &e.Detail, &e.At); err != nil {
			return nil, err
		}
		events = append(events, e)
	}
	return events, rows.Err()
}

// CoordinationChannel is the Postgres channel that says a scope's board changed.
const CoordinationChannel = "memro_coordination"

// NotifyCoordination tells every server instance that scopeKey's board changed.
func (s *Store) NotifyCoordination(ctx context.Context, scopeKey string) error {
	_, err := s.Pool.Exec(ctx, `SELECT pg_notify($1, $2)`, CoordinationChannel, scopeKey)
	return err
}

// ClaimPushWait reports whether an agent may buzz the phones now: true at most
// once per `every` per agent, across all server instances.
func (s *Store) ClaimPushWait(ctx context.Context, scopeKey, session string, every time.Duration) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `INSERT INTO push_waits (scope_key, session, pushed_at) VALUES ($1, $2, NOW())
		ON CONFLICT (scope_key, session) DO UPDATE SET pushed_at = NOW()
		WHERE push_waits.pushed_at < NOW() - $3::interval`, scopeKey, session, every)
	return tag.RowsAffected() == 1, err
}
