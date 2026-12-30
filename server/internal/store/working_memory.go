// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// Working memory limits (ADR 0056).
const (
	WorkingMemoryMaxLines = 40
	WorkingMemoryIdle     = 14 * 24 * time.Hour // kept this long after the last line
	WorkingMemoryAfterEnd = 3 * 24 * time.Hour  // and this long after the task ends
)

// WorkingLine is one thing a task's next session should know.
type WorkingLine struct {
	Kind       string    `json:"kind"` // goal, decision, tried, test, step, question
	Text       string    `json:"text"`
	Session    string    `json:"session,omitempty"`
	AuthorType string    `json:"author_type,omitempty"` // server-derived for decision lines
	At         time.Time `json:"at"`
}

type WorkingMemory struct {
	Key        string        `json:"key"`
	Repo       string        `json:"repo"`
	Lines      []WorkingLine `json:"lines"`
	UpdatedAt  time.Time     `json:"updated_at"`
	FinishedAt *time.Time    `json:"finished_at,omitempty"`
}

// AppendWorkingMemory adds lines to a task's record, keeping the newest
// WorkingMemoryMaxLines; a goal or decision outlives older steps and tests.
func (s *Store) AppendWorkingMemory(ctx context.Context, scope, key, repo string, add []WorkingLine) (*WorkingMemory, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	// Make sure the row exists, then lock it: two turns ending at once must
	// both land, not overwrite each other.
	if _, err = tx.Exec(ctx, `INSERT INTO working_memory (scope_key, key, repo, expires_at) VALUES ($1, $2, $3, NOW())
		ON CONFLICT (scope_key, key) DO NOTHING`, scope, key, repo); err != nil {
		return nil, err
	}
	var raw []byte
	var live bool
	if err = tx.QueryRow(ctx, `SELECT lines, expires_at > NOW() FROM working_memory WHERE scope_key = $1 AND key = $2 FOR UPDATE`, scope, key).Scan(&raw, &live); err != nil {
		return nil, err
	}
	var lines []WorkingLine
	if live {
		_ = json.Unmarshal(raw, &lines)
	}
	lines = trimWorkingLines(append(lines, add...))
	out, _ := json.Marshal(lines)
	w := &WorkingMemory{Key: key, Repo: repo, Lines: lines}
	err = tx.QueryRow(ctx, `INSERT INTO working_memory (scope_key, key, repo, lines, updated_at, expires_at)
		VALUES ($1, $2, $3, $4, NOW(), NOW() + make_interval(secs => $5))
		ON CONFLICT (scope_key, key) DO UPDATE SET lines = EXCLUDED.lines, updated_at = NOW(),
			repo = CASE WHEN EXCLUDED.repo = '' THEN working_memory.repo ELSE EXCLUDED.repo END,
			expires_at = CASE WHEN working_memory.finished_at IS NULL OR working_memory.expires_at <= NOW()
				THEN EXCLUDED.expires_at ELSE working_memory.expires_at END,
			finished_at = CASE WHEN working_memory.expires_at <= NOW() THEN NULL ELSE working_memory.finished_at END
		RETURNING repo, updated_at, finished_at`, scope, key, repo, out, WorkingMemoryIdle.Seconds()).Scan(&w.Repo, &w.UpdatedAt, &w.FinishedAt)
	if err != nil {
		return nil, err
	}
	return w, tx.Commit(ctx)
}

// trimWorkingLines keeps at most WorkingMemoryMaxLines, dropping the oldest
// steps and tests first, then the oldest of anything.
func trimWorkingLines(lines []WorkingLine) []WorkingLine {
	for len(lines) > WorkingMemoryMaxLines {
		drop := 0
		for i, l := range lines {
			if l.Kind == "step" || l.Kind == "test" {
				drop = i
				break
			}
		}
		lines = append(lines[:drop], lines[drop+1:]...)
	}
	return lines
}

// GetWorkingMemory is a task's live record, or nil.
func (s *Store) GetWorkingMemory(ctx context.Context, scope, key string) (*WorkingMemory, error) {
	w := &WorkingMemory{Key: key}
	var raw []byte
	err := s.Pool.QueryRow(ctx, `SELECT repo, lines, updated_at, finished_at FROM working_memory
		WHERE scope_key = $1 AND key = $2 AND expires_at > NOW()`, scope, key).Scan(&w.Repo, &raw, &w.UpdatedAt, &w.FinishedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(raw, &w.Lines)
	return w, nil
}

// FinishWorkingMemory marks a task done: its record expires WorkingMemoryAfterEnd
// later. The lines are read in the same locked update, so a line appended at
// the same moment is either in the result or after the finish, never lost
// between a read and the update. nil when there is no live record.
func (s *Store) FinishWorkingMemory(ctx context.Context, scope, key string) (*WorkingMemory, error) {
	w := &WorkingMemory{Key: key}
	var raw []byte
	err := s.Pool.QueryRow(ctx, `UPDATE working_memory SET finished_at = COALESCE(finished_at, NOW()),
		expires_at = LEAST(expires_at, NOW() + make_interval(secs => $3))
		WHERE scope_key = $1 AND key = $2 AND expires_at > NOW()
		RETURNING repo, lines, updated_at, finished_at`,
		scope, key, WorkingMemoryAfterEnd.Seconds()).Scan(&w.Repo, &raw, &w.UpdatedAt, &w.FinishedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(raw, &w.Lines)
	return w, nil
}

// DeleteExpiredWorkingMemory removes records past their expiry.
func (s *Store) DeleteExpiredWorkingMemory(ctx context.Context) (int64, error) {
	tag, err := s.Pool.Exec(ctx, `DELETE FROM working_memory WHERE expires_at <= NOW()`)
	return tag.RowsAffected(), err
}
