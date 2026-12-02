package store

import (
	"context"
	"time"
)

// PresenceFresh is how long a machine's last sync counts; its coordinator
// syncs at least every 10 s.
const PresenceFresh = 30 * time.Second

// Presence is one claim a machine's local coordinator holds (ADR 0038).
type Presence struct {
	Machine   string    `json:"machine"`
	Session   string    `json:"session"`
	Resource  string    `json:"resource"`
	Intent    string    `json:"intent"`
	Since     time.Time `json:"since"`
	UpdatedAt time.Time `json:"updated_at"`
}

// ReplacePresence makes rows the whole of what a machine holds now.
func (s *Store) ReplacePresence(ctx context.Context, scopeKey, machine string, rows []Presence) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `DELETE FROM coordination_presence WHERE scope_key = $1 AND machine_id = $2`, scopeKey, machine); err != nil {
		return err
	}
	if len(rows) > 0 {
		sessions, resources, intents, since := make([]string, len(rows)), make([]string, len(rows)), make([]string, len(rows)), make([]time.Time, len(rows))
		for i, r := range rows {
			sessions[i], resources[i], intents[i], since[i] = sessionOrDefault(r.Session), NormalizeResource(r.Resource), r.Intent, r.Since
			if since[i].IsZero() {
				since[i] = time.Now()
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_presence (scope_key, machine_id, session, resource, intent, since)
			SELECT $1, $2, s, r, i, t FROM unnest($3::text[], $4::text[], $5::text[], $6::timestamptz[]) AS u(s, r, i, t)
			ON CONFLICT DO NOTHING`, scopeKey, machine, sessions, resources, intents, since); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// FreshPresence lists what machines other than `except` hold, from syncs in
// the last PresenceFresh. except "" lists every machine.
func (s *Store) FreshPresence(ctx context.Context, scopeKey, except string) ([]Presence, error) {
	rows, err := s.Pool.Query(ctx, `SELECT machine_id, session, resource, intent, since, updated_at
		FROM coordination_presence
		WHERE scope_key = $1 AND machine_id <> $2 AND updated_at > NOW() - $3::interval
		ORDER BY resource`, scopeKey, except, PresenceFresh)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Presence{}
	for rows.Next() {
		var p Presence
		if err := rows.Scan(&p.Machine, &p.Session, &p.Resource, &p.Intent, &p.Since, &p.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// PresenceOverlapping lists fresh presence on resource, a folder holding it,
// or a path inside it, from sessions other than session.
func (s *Store) PresenceOverlapping(ctx context.Context, scopeKey, resource, session string) ([]Presence, error) {
	resource = NormalizeResource(resource)
	rows, err := s.Pool.Query(ctx, `SELECT machine_id, session, resource, intent, since, updated_at
		FROM coordination_presence
		WHERE scope_key = $1 AND updated_at > NOW() - $4::interval AND session <> $3 AND `+overlapsSQL+`
		LIMIT 5`, scopeKey, resource, session, PresenceFresh, containingFolders(resource))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Presence{}
	for rows.Next() {
		var p Presence
		if err := rows.Scan(&p.Machine, &p.Session, &p.Resource, &p.Intent, &p.Since, &p.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// IntentsOverlapping lists other sessions' live intents on resource (or a
// folder holding it, or a file inside it), as presence: how an agent editing
// a held file in another checkout tells the holder it is there too.
func (s *Store) IntentsOverlapping(ctx context.Context, scopeKey, resource, session string) ([]Presence, error) {
	resource = NormalizeResource(resource)
	rows, err := s.Pool.Query(ctx, `SELECT session, resource, intent, created_at
		FROM coordination_intents
		WHERE scope_key = $1 AND expires_at > NOW() AND session <> $3 AND resource NOT LIKE $4 AND `+overlapsSQL+`
		ORDER BY created_at DESC LIMIT 5`, scopeKey, resource, session, "inbox/%", containingFolders(resource))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Presence{}
	for rows.Next() {
		var p Presence
		if err := rows.Scan(&p.Session, &p.Resource, &p.Intent, &p.Since); err != nil {
			return nil, err
		}
		p.UpdatedAt = p.Since
		out = append(out, p)
	}
	return out, rows.Err()
}
