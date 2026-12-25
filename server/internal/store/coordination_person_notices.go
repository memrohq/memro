// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const personConflictSuggestedOrder = "If one PR is already open, merge it first and rebase the other branch; otherwise agree which change should be the base before either merges."

var personConflictSuggestions = []string{"wait", "coordinate", "split the change", "rebase after the other PR merges"}

// PersonConflictNotice is a conflict item addressed to one team member.
type PersonConflictNotice struct {
	ID             string    `json:"id"`
	Session        string    `json:"session"`
	OtherSession   string    `json:"other_session"`
	OtherPerson    string    `json:"other_person"`
	Resource       string    `json:"resource"`
	Message        string    `json:"message"`
	SuggestedOrder string    `json:"suggested_order"`
	Suggestions    []string  `json:"suggestions"`
	CreatedAt      time.Time `json:"created_at"`
}

// insertPersonConflictNotices stores one notice for each person when the
// sessions are owned by two different, unambiguous team members. It is called
// inside the same transaction as the agent notices and their dedupe record.
func (s *Store) insertPersonConflictNotices(ctx context.Context, tx pgx.Tx, scope, pairKey, session, otherSession, agentSession, agentID, resource, message string) (bool, error) {
	if !strings.HasPrefix(scope, "team:") && !strings.HasPrefix(scope, "project:") {
		return false, nil
	}
	current, err := sessionPerson(ctx, tx, scope, session, agentSession, agentID)
	if err != nil {
		return false, err
	}
	other, err := sessionPerson(ctx, tx, scope, otherSession, agentSession, agentID)
	if err != nil {
		return false, err
	}
	if current == nil || other == nil || *current == *other {
		return false, nil
	}
	var currentEmail, otherEmail string
	if err := tx.QueryRow(ctx, `SELECT email FROM users WHERE id=$1`, *current).Scan(&currentEmail); err != nil {
		return false, err
	}
	if err := tx.QueryRow(ctx, `SELECT email FROM users WHERE id=$1`, *other).Scan(&otherEmail); err != nil {
		return false, err
	}
	suggestions, err := json.Marshal(personConflictSuggestions)
	if err != nil {
		return false, err
	}
	for _, recipient := range []struct {
		user, other                       uuid.UUID
		session, otherSession, otherEmail string
	}{{*current, *other, session, otherSession, otherEmail}, {*other, *current, otherSession, session, currentEmail}} {
		body := fmt.Sprintf("Your agent %s and %s's agent %s overlap on %s. %s", recipient.session, recipient.otherEmail, recipient.otherSession, resource, message)
		if _, err := tx.Exec(ctx, `INSERT INTO coordination_person_conflict_notices
			(id,scope_key,recipient_user_id,other_user_id,pair_key,session,other_session,resource,message,suggested_order,suggestions,expires_at)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,NOW()+INTERVAL '7 days')`,
			uuid.New(), scope, recipient.user, recipient.other, pairKey, recipient.session, recipient.otherSession,
			resource, body, personConflictSuggestedOrder, string(suggestions)); err != nil {
			return false, err
		}
	}
	return true, nil
}

// sessionPerson returns the single human who owns a session in this scope.
// Ambiguous identities are deliberately not notified.
func sessionPerson(ctx context.Context, tx pgx.Tx, scope, session, currentSession, agentID string) (*uuid.UUID, error) {
	rows, err := tx.Query(ctx, `SELECT DISTINCT user_id FROM (
		SELECT ms.user_id
		FROM coordination_presence p
		JOIN coordination_machine_syncs ms ON ms.scope_key=p.scope_key AND ms.machine_id=p.machine_id
		WHERE p.scope_key=$1 AND p.session=$2 AND ms.user_id IS NOT NULL AND ms.updated_at>NOW()-$3::interval
		UNION
		SELECT ai.user_id
		FROM coordination_leases l JOIN agent_identities ai ON ai.id=l.holder_agent_id
		WHERE l.scope_key=$1 AND l.holder_session=$2 AND l.released_at IS NULL AND l.expires_at>NOW() AND ai.user_id IS NOT NULL
		UNION
		SELECT ai.user_id FROM agent_identities ai WHERE ai.id=$4 AND ai.user_id IS NOT NULL AND $2=$5
	) owners WHERE user_id IS NOT NULL`, scope, session, PresenceFresh, agentID, currentSession)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var owner *uuid.UUID
	for rows.Next() {
		var id uuid.UUID
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		if owner != nil && *owner != id {
			return nil, rows.Err()
		}
		copy := id
		owner = &copy
	}
	return owner, rows.Err()
}

// CoordinationPersonConflictNotices returns visible notices for this person
// and scope. The route already checks team/project membership before calling.
func (s *Store) CoordinationPersonConflictNotices(ctx context.Context, scope string, userID uuid.UUID, limit int) ([]PersonConflictNotice, error) {
	if limit < 1 || limit > 100 {
		limit = 100
	}
	rows, err := s.Pool.Query(ctx, `SELECT n.id,n.session,n.other_session,u.email,n.resource,n.message,n.suggested_order,n.suggestions,n.created_at
		FROM coordination_person_conflict_notices n JOIN users u ON u.id=n.other_user_id
		WHERE n.scope_key=$1 AND n.recipient_user_id=$2 AND n.expires_at>NOW() AND n.dismissed_at IS NULL
		ORDER BY n.created_at DESC,n.id DESC LIMIT $3`, scope, userID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	notices := []PersonConflictNotice{}
	for rows.Next() {
		var notice PersonConflictNotice
		var suggestions []byte
		if err := rows.Scan(&notice.ID, &notice.Session, &notice.OtherSession, &notice.OtherPerson, &notice.Resource, &notice.Message, &notice.SuggestedOrder, &suggestions, &notice.CreatedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(suggestions, &notice.Suggestions); err != nil {
			return nil, err
		}
		notices = append(notices, notice)
	}
	return notices, rows.Err()
}

// DismissCoordinationPersonConflictNotice dismisses an inbox item only for its
// recipient. The boolean deliberately does not distinguish a missing notice
// from one owned by another person.
func (s *Store) DismissCoordinationPersonConflictNotice(ctx context.Context, noticeID, userID uuid.UUID) (bool, error) {
	tag, err := s.Pool.Exec(ctx, `UPDATE coordination_person_conflict_notices
		SET dismissed_at=NOW()
		WHERE id=$1 AND recipient_user_id=$2 AND dismissed_at IS NULL AND expires_at>NOW()`, noticeID, userID)
	if err != nil {
		return false, err
	}
	return tag.RowsAffected() == 1, nil
}
