// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

var ErrCommandPayloadConflict = errors.New("command_id was already used with a different payload")
var ErrCommandNotFound = errors.New("command not found for this machine")
var ErrMachineRunnerBound = errors.New("machine already has a fresh command runner binding")

type QueuedCommand struct {
	Payload      json.RawMessage
	Status       string
	Reason       string
	ExpiresAt    time.Time
	Transitioned bool
}

type CommandTransition struct {
	CommandID string
	MachineID string
	Action    string
	Status    string
	Reason    string
	Changed   bool
}

// CommandRun returns the current machine-presence card for the addressed run.
func (s *Store) CommandRun(ctx context.Context, scope, machine, session string) (agentID, repoID string, status json.RawMessage, ok bool, err error) {
	err = s.Pool.QueryRow(ctx, `SELECT repo_id, status FROM coordination_presence
		WHERE scope_key=$1 AND machine_id=$2 AND session=$3 AND resource='agents/' || $3
		AND updated_at>NOW()-$4::interval LIMIT 1`, scope, normalizeCommandMachine(machine), session, PresenceFresh).
		Scan(&repoID, &status)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", nil, false, nil
	}
	if err != nil {
		return "", "", nil, false, err
	}
	var card struct {
		AgentID string `json:"agent_id"`
	}
	if err = json.Unmarshal(status, &card); err != nil {
		return "", "", nil, false, err
	}
	return card.AgentID, repoID, status, true, nil
}

func (s *Store) MachineSyncAgent(ctx context.Context, scope, machine string) (agentID, runnerKeyID string, found bool, err error) {
	err = s.Pool.QueryRow(ctx, `SELECT agent_id, runner_key_id::text FROM coordination_machine_command_keys WHERE scope_key=$1 AND machine_id=$2 AND updated_at>NOW()-$3::interval`,
		scope, normalizeCommandMachine(machine), PresenceFresh).Scan(&agentID, &runnerKeyID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", false, nil
	}
	return agentID, runnerKeyID, err == nil, err
}

// CommandsQueued reports whether a machine has commands it has not pulled yet,
// so its coordinator only starts the runner when there is work.
func (s *Store) CommandsQueued(ctx context.Context, scope, machine string) (bool, error) {
	var queued bool
	err := s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM coordination_commands
		WHERE scope_key=$1 AND machine_id=$2 AND status='queued' AND expires_at>NOW())`, scope, normalizeCommandMachine(machine)).Scan(&queued)
	return queued, err
}

// BindMachineRunner keeps command credentials separate from the machine's
// presence rows, which remain shared with the local coordinator protocol.
func (s *Store) BindMachineRunner(ctx context.Context, scope, machine, agentID string, runnerKeyID uuid.UUID) error {
	tag, err := s.Pool.Exec(ctx, `INSERT INTO coordination_machine_command_keys(scope_key,machine_id,agent_id,runner_key_id,updated_at)
		VALUES ($1,$2,$3,$4,NOW()) ON CONFLICT (scope_key,machine_id) DO UPDATE
		SET agent_id=EXCLUDED.agent_id,runner_key_id=EXCLUDED.runner_key_id,updated_at=NOW()
		WHERE coordination_machine_command_keys.updated_at <= NOW()-$5::interval
		   OR (coordination_machine_command_keys.agent_id=EXCLUDED.agent_id AND coordination_machine_command_keys.runner_key_id=EXCLUDED.runner_key_id)`,
		scope, normalizeCommandMachine(machine), agentID, runnerKeyID, PresenceFresh)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrMachineRunnerBound
	}
	return nil
}

// EnqueueCommand is idempotent for a sender and command ID. The payload hash
// deliberately includes expiry, target generation, action and request digest.
func (s *Store) EnqueueCommand(ctx context.Context, scope, senderID, commandID, machineID string, payload json.RawMessage, expiresAt time.Time) (*QueuedCommand, bool, error) {
	sum := sha256.Sum256(payload)
	hash := hex.EncodeToString(sum[:])
	tag, err := s.Pool.Exec(ctx, `INSERT INTO coordination_commands
		(scope_key,sender_user_id,command_id,machine_id,payload,payload_hash,status,expires_at)
		VALUES ($1,$2,$3,$4,$5::jsonb,$6,'queued',$7) ON CONFLICT (scope_key,command_id) DO NOTHING`,
		scope, senderID, commandID, normalizeCommandMachine(machineID), string(payload), hash, expiresAt)
	if err != nil {
		return nil, false, err
	}
	created := tag.RowsAffected() == 1
	var out QueuedCommand
	var priorHash string
	var priorSender string
	err = s.Pool.QueryRow(ctx, `SELECT payload,payload_hash,status,reason,expires_at,sender_user_id::text FROM coordination_commands
		WHERE scope_key=$1 AND command_id=$2`, scope, commandID).
		Scan(&out.Payload, &priorHash, &out.Status, &out.Reason, &out.ExpiresAt, &priorSender)
	if err != nil {
		return nil, false, err
	}
	if priorHash != hash || priorSender != senderID {
		return nil, false, ErrCommandPayloadConflict
	}
	return &out, created, nil
}

// PullCommands expires overdue work, then marks queued rows delivered before
// returning them. Delivered rows remain visible until a terminal receipt so a
// lost poll response does not lose the command; the runner journal fences replay.
func (s *Store) PullCommands(ctx context.Context, scope, machine string, limit int) ([]QueuedCommand, []CommandTransition, error) {
	machine = normalizeCommandMachine(machine)
	if limit < 1 || limit > 100 {
		limit = 100
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, nil, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `UPDATE coordination_commands SET status='expired',reason='command expired before delivery',updated_at=NOW()
		WHERE scope_key=$1 AND machine_id=$2 AND status IN ('queued','delivered') AND expires_at<=NOW()
		RETURNING command_id,machine_id,payload->>'action'`, scope, machine)
	if err != nil {
		return nil, nil, err
	}
	expired := []CommandTransition{}
	for rows.Next() {
		var event CommandTransition
		event.Status, event.Reason, event.Changed = "expired", "command expired before delivery", true
		if err := rows.Scan(&event.CommandID, &event.MachineID, &event.Action); err != nil {
			rows.Close()
			return nil, nil, err
		}
		expired = append(expired, event)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, nil, err
	}
	rows.Close()
	rows, err = tx.Query(ctx, `WITH picked AS (
		SELECT scope_key,sender_user_id,command_id,status AS prior_status FROM coordination_commands
		WHERE scope_key=$1 AND machine_id=$2 AND status IN ('queued','delivered') AND expires_at>NOW()
		ORDER BY created_at,command_id LIMIT $3 FOR UPDATE SKIP LOCKED
	) UPDATE coordination_commands c SET status='delivered',updated_at=CASE WHEN p.prior_status='queued' THEN NOW() ELSE c.updated_at END
	FROM picked p WHERE c.scope_key=p.scope_key AND c.sender_user_id=p.sender_user_id AND c.command_id=p.command_id
	RETURNING c.payload,c.status,c.reason,c.expires_at,(p.prior_status='queued')`, scope, machine, limit)
	if err != nil {
		return nil, nil, err
	}
	commands := []QueuedCommand{}
	for rows.Next() {
		var command QueuedCommand
		if err := rows.Scan(&command.Payload, &command.Status, &command.Reason, &command.ExpiresAt, &command.Transitioned); err != nil {
			rows.Close()
			return nil, nil, err
		}
		commands = append(commands, command)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, nil, err
	}
	rows.Close()
	if err := tx.Commit(ctx); err != nil {
		return nil, nil, err
	}
	return commands, expired, nil
}

func (s *Store) RecordCommandReceipt(ctx context.Context, scope, agentID, runnerKeyID, commandID, receiptStatus, reason string) (*CommandTransition, error) {
	finalStatus := receiptStatus
	if receiptStatus == "applied" {
		finalStatus = "done"
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	var event CommandTransition
	var expiresAt time.Time
	err = tx.QueryRow(ctx, `SELECT c.machine_id,c.payload->>'action',c.status,c.reason,c.expires_at FROM coordination_commands c
		WHERE c.scope_key=$1 AND c.command_id=$2
		AND EXISTS (SELECT 1 FROM coordination_machine_command_keys m WHERE m.scope_key=c.scope_key AND m.machine_id=c.machine_id AND m.agent_id=$3 AND m.runner_key_id=$4::uuid AND m.updated_at>NOW()-$5::interval)
		FOR UPDATE OF c`, scope, commandID, agentID, runnerKeyID, PresenceFresh).
		Scan(&event.MachineID, &event.Action, &event.Status, &event.Reason, &expiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrCommandNotFound
	}
	if err != nil {
		return nil, err
	}
	event.CommandID = commandID
	if event.Status == "done" || event.Status == "failed" || event.Status == "rejected" || event.Status == "expired" {
		return &event, nil
	}
	event.Changed = true
	if !expiresAt.After(time.Now()) {
		event.Status, event.Reason = "expired", "command expired before receipt"
	} else {
		event.Status, event.Reason = finalStatus, reason
	}
	if _, err := tx.Exec(ctx, `UPDATE coordination_commands SET status=$3,reason=$4,updated_at=NOW()
		WHERE scope_key=$1 AND command_id=$2`, scope, commandID, event.Status, event.Reason); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return &event, nil
}

func normalizeCommandMachine(machine string) string {
	return strings.ToLower(strings.TrimSpace(machine))
}
