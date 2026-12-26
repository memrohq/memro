// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

var ErrSpendValidation = errors.New("invalid spend request")

type SpendLimit struct {
	Kind           string    `json:"kind"`
	Period         string    `json:"period"`
	Subject        string    `json:"subject,omitempty"`
	Project        string    `json:"project,omitempty"`
	CapUSD         float64   `json:"cap_usd"`
	WarningPercent float64   `json:"warning_percent"`
	UpdatedAt      time.Time `json:"updated_at"`
}

type SpendRequest struct {
	EventID   string  `json:"event_id,omitempty"`
	RunID     string  `json:"run_id"`
	AgentID   string  `json:"agent_id"`
	PersonID  string  `json:"person_id,omitempty"`
	Project   string  `json:"project,omitempty"`
	TaskID    string  `json:"task_id,omitempty"`
	AmountUSD float64 `json:"amount_usd"`
	// ReservationID names a reservation (#380): reserve sets it aside, a report
	// carrying it settles it, release drops it.
	ReservationID string `json:"reservation_id,omitempty"`
	TTLSeconds    int    `json:"ttl_seconds,omitempty"`
}

type SpendDecision struct {
	Allowed      bool    `json:"allowed"`
	Warning      bool    `json:"warning"`
	SpentUSD     float64 `json:"spent_usd"`
	EstimateUSD  float64 `json:"estimate_usd"`
	RemainingUSD float64 `json:"remaining_usd,omitempty"`
	Reason       string  `json:"reason,omitempty"`
}

type AgentSpend struct {
	AgentID string  `json:"agent_id"`
	USD     float64 `json:"usd"`
}
type PersonSpend struct {
	PersonID string  `json:"person_id"`
	USD      float64 `json:"usd"`
}
type ProjectSpend struct {
	Project string  `json:"project"`
	USD     float64 `json:"usd"`
}
type TaskSpend struct {
	TaskID string  `json:"task_id"`
	USD    float64 `json:"usd"`
}

type SpendTotals struct {
	TodayUSD  float64        `json:"today_usd"`
	ByAgent   []AgentSpend   `json:"by_agent"`
	ByPerson  []PersonSpend  `json:"by_person"`
	ByProject []ProjectSpend `json:"by_project"`
	ByTask    []TaskSpend    `json:"by_task"`
}

func (s *Store) SetSpendLimit(ctx context.Context, scope string, limit SpendLimit) error {
	if limit.Kind != "org" && limit.Kind != "person" && limit.Kind != "project" {
		return fmt.Errorf("%w: kind must be org, person, or project", ErrSpendValidation)
	}
	if limit.Period != "day" && limit.Period != "project" && limit.Period != "run" {
		return fmt.Errorf("%w: period must be day, project, or run", ErrSpendValidation)
	}
	if limit.CapUSD < 0 || limit.WarningPercent <= 0 || limit.WarningPercent > 100 {
		return fmt.Errorf("%w: cap_usd must be non-negative and warning_percent must be between 0 and 100", ErrSpendValidation)
	}
	if (limit.Kind == "person" && limit.Subject == "") || (limit.Kind == "project" && limit.Subject == "") || (limit.Period == "project" && limit.Project == "") {
		return fmt.Errorf("%w: person or project subject is required for this limit", ErrSpendValidation)
	}
	_, err := s.Pool.Exec(ctx, `INSERT INTO coordination_spend_limits(scope_key,kind,period,subject,project,cap_usd,warning_percent,updated_at)
		VALUES($1,$2,$3,$4,$5,$6,$7,NOW()) ON CONFLICT(scope_key,kind,period,subject,project)
		DO UPDATE SET cap_usd=EXCLUDED.cap_usd,warning_percent=EXCLUDED.warning_percent,updated_at=NOW()`,
		scope, limit.Kind, limit.Period, limit.Subject, limit.Project, limit.CapUSD, limit.WarningPercent)
	return err
}

func (s *Store) SpendLimits(ctx context.Context, scope string) ([]SpendLimit, error) {
	rows, err := s.Pool.Query(ctx, `SELECT kind,period,subject,project,cap_usd,warning_percent,updated_at FROM coordination_spend_limits WHERE scope_key=$1 ORDER BY kind,period,subject,project`, scope)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]SpendLimit, 0)
	for rows.Next() {
		var limit SpendLimit
		if err := rows.Scan(&limit.Kind, &limit.Period, &limit.Subject, &limit.Project, &limit.CapUSD, &limit.WarningPercent, &limit.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, limit)
	}
	return out, rows.Err()
}

func (s *Store) RecordSpend(ctx context.Context, scope string, req SpendRequest) (SpendDecision, error) {
	if req.EventID == "" || req.RunID == "" || req.AgentID == "" || req.AmountUSD < 0 {
		return SpendDecision{}, fmt.Errorf("%w: event_id, run_id, agent_id, and non-negative amount_usd are required", ErrSpendValidation)
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return SpendDecision{}, err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, scope); err != nil {
		return SpendDecision{}, err
	}
	if req.ReservationID != "" { // the actual spend replaces what was set aside
		if _, err := tx.Exec(ctx, `DELETE FROM coordination_spend_events WHERE scope_key=$1 AND event_id=$2 AND agent_id=$3 AND reserved`,
			scope, reservationEvent(req.ReservationID), req.AgentID); err != nil {
			return SpendDecision{}, err
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO coordination_spend_events(scope_key,event_id,run_id,agent_id,person_id,project,task_id,amount_usd)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(scope_key,event_id) DO NOTHING`, scope, req.EventID, req.RunID, req.AgentID, req.PersonID, req.Project, req.TaskID, req.AmountUSD); err != nil {
		return SpendDecision{}, err
	}
	check := req
	check.AmountUSD = 0 // reported spend is already included in the ledger
	decision, err := evaluateSpend(ctx, tx, scope, check)
	if err != nil {
		return SpendDecision{}, err
	}
	decision.EstimateUSD = req.AmountUSD
	if err := tx.Commit(ctx); err != nil {
		return SpendDecision{}, err
	}
	return decision, nil
}

const (
	defaultReservationTTL = 10 * time.Minute
	maxReservationTTL     = time.Hour
)

func reservationEvent(id string) string { return "reserve:" + id }

// ReserveSpend sets amount_usd aside against every limit that applies, under the
// same scope lock as reports, and only if it fits: two gateways can't both
// spend the last of a cap. Reserving the same ID again is a no-op.
func (s *Store) ReserveSpend(ctx context.Context, scope string, req SpendRequest) (SpendDecision, error) {
	if req.ReservationID == "" || len(req.ReservationID) > 200 || req.RunID == "" || req.AgentID == "" || req.AmountUSD < 0 {
		return SpendDecision{}, fmt.Errorf("%w: reservation_id, run_id, agent_id, and non-negative amount_usd are required", ErrSpendValidation)
	}
	ttl := defaultReservationTTL
	if req.TTLSeconds > 0 {
		ttl = min(time.Duration(req.TTLSeconds)*time.Second, maxReservationTTL)
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return SpendDecision{}, err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, scope); err != nil {
		return SpendDecision{}, err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM coordination_spend_events WHERE scope_key=$1 AND reserved AND expires_at <= NOW()`, scope); err != nil {
		return SpendDecision{}, err
	}
	var held bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM coordination_spend_events WHERE scope_key=$1 AND event_id=$2 AND reserved)`,
		scope, reservationEvent(req.ReservationID)).Scan(&held); err != nil {
		return SpendDecision{}, err
	}
	if held { // a retry of a reservation that already went through
		check := req
		check.AmountUSD = 0
		decision, err := evaluateSpend(ctx, tx, scope, check)
		decision.Allowed, decision.Reason, decision.EstimateUSD = true, "", req.AmountUSD
		return decision, errors.Join(err, tx.Commit(ctx))
	}
	decision, err := evaluateSpend(ctx, tx, scope, req)
	if err != nil || !decision.Allowed {
		return decision, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO coordination_spend_events(scope_key,event_id,run_id,agent_id,person_id,project,task_id,amount_usd,reserved,expires_at)
		VALUES($1,$2,$3,$4,$5,$6,$7,$8,true,NOW()+$9::interval)`, scope, reservationEvent(req.ReservationID), req.RunID, req.AgentID,
		req.PersonID, req.Project, req.TaskID, req.AmountUSD, fmt.Sprintf("%d seconds", int(ttl.Seconds()))); err != nil {
		return SpendDecision{}, err
	}
	return decision, tx.Commit(ctx)
}

// ReleaseSpend drops the caller's reservation (the request failed before any
// spend). Releasing one that is gone is fine.
func (s *Store) ReleaseSpend(ctx context.Context, scope, agentID, reservationID string) error {
	if reservationID == "" {
		return fmt.Errorf("%w: reservation_id is required", ErrSpendValidation)
	}
	_, err := s.Pool.Exec(ctx, `DELETE FROM coordination_spend_events WHERE scope_key=$1 AND event_id=$2 AND agent_id=$3 AND reserved`,
		scope, reservationEvent(reservationID), agentID)
	return err
}

func (s *Store) CheckSpend(ctx context.Context, scope string, req SpendRequest) (SpendDecision, error) {
	if req.RunID == "" || req.AgentID == "" || req.AmountUSD < 0 {
		return SpendDecision{}, fmt.Errorf("%w: run_id, agent_id, and non-negative amount_usd are required", ErrSpendValidation)
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return SpendDecision{}, err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, scope); err != nil {
		return SpendDecision{}, err
	}
	decision, err := evaluateSpend(ctx, tx, scope, req)
	if err != nil {
		return SpendDecision{}, err
	}
	return decision, tx.Commit(ctx)
}

func evaluateSpend(ctx context.Context, tx interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
	QueryRow(context.Context, string, ...any) pgx.Row
}, scope string, req SpendRequest) (SpendDecision, error) {
	rows, err := tx.Query(ctx, `SELECT kind,period,subject,project,cap_usd,warning_percent FROM coordination_spend_limits WHERE scope_key=$1
		AND ((kind='org' AND subject='') OR (kind='person' AND subject=$2) OR (kind='project' AND subject=$3))
		AND (period<>'project' OR project=$3) ORDER BY kind,period`, scope, req.PersonID, req.Project)
	if err != nil {
		return SpendDecision{}, err
	}
	type spendLimitRow struct {
		kind, period, subject, project string
		capUSD, warningPercent         float64
	}
	limits := make([]spendLimitRow, 0)
	for rows.Next() {
		var limit spendLimitRow
		if err := rows.Scan(&limit.kind, &limit.period, &limit.subject, &limit.project, &limit.capUSD, &limit.warningPercent); err != nil {
			rows.Close()
			return SpendDecision{}, err
		}
		limits = append(limits, limit)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return SpendDecision{}, err
	}
	rows.Close()
	decision := SpendDecision{Allowed: true, EstimateUSD: req.AmountUSD}
	hasLimit := false
	now := time.Now().UTC()
	dayStart := now.Truncate(24 * time.Hour)
	for _, limit := range limits {
		kind, period, subject, capUSD, warningPercent := limit.kind, limit.period, limit.subject, limit.capUSD, limit.warningPercent
		// Live reservations count against limits; expired ones don't.
		query := `SELECT COALESCE(SUM(amount_usd),0) FROM coordination_spend_events WHERE scope_key=$1 AND (NOT reserved OR expires_at > NOW())`
		args := []any{scope}
		switch kind {
		case "person":
			query += " AND person_id=$2"
			args = append(args, subject)
		case "project":
			query += " AND project=$2"
			args = append(args, subject)
		}
		switch period {
		case "day":
			query += fmt.Sprintf(" AND created_at >= $%d", len(args)+1)
			args = append(args, dayStart)
		case "project":
			query += fmt.Sprintf(" AND project = $%d", len(args)+1)
			args = append(args, req.Project)
		case "run":
			query += fmt.Sprintf(" AND run_id = $%d", len(args)+1)
			args = append(args, req.RunID)
		}
		var spent float64
		if err := tx.QueryRow(ctx, query, args...).Scan(&spent); err != nil {
			return SpendDecision{}, err
		}
		remaining := capUSD - spent
		if !hasLimit || remaining < decision.RemainingUSD {
			decision.RemainingUSD = max(0, remaining)
		}
		hasLimit = true
		decision.SpentUSD = max(decision.SpentUSD, spent)
		if capUSD == 0 || spent >= capUSD || spent+req.AmountUSD > capUSD {
			decision.Allowed = false
			decision.Reason = strings.Join([]string{kind, period, "budget reached"}, " ")
		}
		if capUSD > 0 && (spent+req.AmountUSD)/capUSD*100 >= warningPercent {
			decision.Warning = true
		}
	}
	return decision, nil
}

func (s *Store) SpendToday(ctx context.Context, scope string) (SpendTotals, error) {
	var totals SpendTotals
	dayStart := time.Now().UTC().Truncate(24 * time.Hour)
	if err := s.Pool.QueryRow(ctx, `SELECT COALESCE(SUM(amount_usd),0) FROM coordination_spend_events WHERE scope_key=$1 AND NOT reserved AND created_at >= $2`, scope, dayStart).Scan(&totals.TodayUSD); err != nil {
		return totals, err
	}
	agents, err := spendGroup(ctx, s, scope, dayStart, "agent_id")
	if err != nil {
		return totals, err
	}
	for _, item := range agents {
		totals.ByAgent = append(totals.ByAgent, AgentSpend{item.Key, item.USD})
	}
	people, err := spendGroup(ctx, s, scope, dayStart, "person_id")
	if err != nil {
		return totals, err
	}
	for _, item := range people {
		if item.Key != "" {
			totals.ByPerson = append(totals.ByPerson, PersonSpend{item.Key, item.USD})
		}
	}
	projects, err := spendGroup(ctx, s, scope, dayStart, "project")
	if err != nil {
		return totals, err
	}
	for _, item := range projects {
		if item.Key != "" {
			totals.ByProject = append(totals.ByProject, ProjectSpend{item.Key, item.USD})
		}
	}
	tasks, err := spendGroup(ctx, s, scope, dayStart, "task_id")
	if err != nil {
		return totals, err
	}
	for _, item := range tasks {
		if item.Key != "" {
			totals.ByTask = append(totals.ByTask, TaskSpend{item.Key, item.USD})
		}
	}
	return totals, nil
}

type spendGroupRow struct {
	Key string
	USD float64
}

func spendGroup(ctx context.Context, s *Store, scope string, since time.Time, column string) ([]spendGroupRow, error) {
	if column != "agent_id" && column != "person_id" && column != "project" && column != "task_id" {
		return nil, errors.New("invalid spend group")
	}
	rows, err := s.Pool.Query(ctx, `SELECT `+column+`,SUM(amount_usd) FROM coordination_spend_events WHERE scope_key=$1 AND NOT reserved AND created_at >= $2 GROUP BY `+column+` ORDER BY 2 DESC`, scope, since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []spendGroupRow{}
	for rows.Next() {
		var item spendGroupRow
		if err := rows.Scan(&item.Key, &item.USD); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}
