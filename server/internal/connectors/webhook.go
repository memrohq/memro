// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package connectors

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/memrohq/memro/server/internal/metrics"
)

// Only verified deliveries reach here. Commit the receipt with its work so
// a database failure or process crash cannot swallow the provider's retry.
func (m *Manager) delivery(ctx context.Context, provider, id string, apply func(pgx.Tx) error) (bool, error) {
	if m.deps.Pool == nil { // signature/replay tests
		return m.ClaimWebhookDelivery(ctx, provider, id)
	}
	tx, err := m.deps.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	if id != "" {
		claimed, err := claimDelivery(ctx, tx, provider, id)
		if err != nil {
			return false, err
		}
		if !claimed {
			metrics.ConnectorWebhooks.WithLabelValues(provider, "duplicate").Inc()
			return false, nil
		}
	}
	if err := apply(tx); err != nil {
		return false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	m.nudge()
	return true, nil
}

// An empty account is allowed only for providers that route by source.
// Otherwise match the account, and the chosen source when one was supplied.
type webhookChange struct {
	account, source string
	siteHost        string
	kind, key       string
	payload         any
	delay           time.Duration
	deleteKey       string
	deletedAt       time.Time
}

type removal struct {
	target conn
	count  int
}

func (m *Manager) applyChange(ctx context.Context, tx pgx.Tx, provider string, ch webhookChange) ([]removal, error) {
	if ch.account == "" && ch.source == "" && ch.siteHost == "" {
		return nil, nil
	}
	rows, err := tx.Query(ctx, `SELECT c.id, c.tenant_id, c.agent_id, c.account_id, c.credentials FROM connector_connections c
		WHERE c.provider = $1 AND c.status = 'active' AND ($2 = '' OR c.account_id = $2)
			AND ($3 = '' OR EXISTS (SELECT 1 FROM connector_sources s
				WHERE s.connection_id = c.id AND s.external_id = $3 AND s.enabled))
		ORDER BY c.id`, provider, ch.account, ch.source)
	if err != nil {
		return nil, err
	}
	targets, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (struct {
		connection conn
		sealed     []byte
	}, error) {
		c := conn{Connection: Connection{Provider: provider}}
		var account string
		var sealed []byte
		err := row.Scan(&c.ID, &c.TenantID, &c.AgentID, &account, &sealed)
		c.AccountID = account
		return struct {
			connection conn
			sealed     []byte
		}{connection: c, sealed: sealed}, err
	})
	if err != nil {
		return nil, err
	}
	var removed []removal
	for _, target := range targets {
		c := target.connection
		if ch.siteHost != "" {
			var creds map[string]any
			if _, err := m.sealer.Open(target.sealed, c.ID.String(), &creds); err != nil {
				return nil, &permanentError{msg: "cannot decrypt connector credentials for Jira webhook routing"}
			}
			siteURL, _ := creds["site_url"].(string)
			if jiraSiteHost(siteURL) != ch.siteHost {
				continue
			}
		}
		if ch.deleteKey != "" {
			if ch.deletedAt.IsZero() {
				ch.deletedAt = m.now()
			}
			if err := scopeConnection(ctx, tx, &c); err != nil {
				return nil, err
			}
			n, err := deleteItem(ctx, tx, c.ID, ch.deleteKey, ch.deletedAt)
			if err != nil {
				return nil, err
			}
			if n > 0 {
				removed = append(removed, removal{target: c, count: n})
			}
		} else if err := m.enqueue(ctx, tx, c.ID, ch.kind, ch.key, ch.payload, ch.delay); err != nil {
			return nil, err
		}
	}
	return removed, nil
}

func (m *Manager) receiveChange(ctx context.Context, provider, id string, ch webhookChange) int {
	var removed []removal
	_, err := m.delivery(ctx, provider, id, func(tx pgx.Tx) error {
		var err error
		removed, err = m.applyChange(ctx, tx, provider, ch)
		return err
	})
	if err != nil {
		slog.Error("apply connector webhook", "provider", provider, "err", err)
		return http.StatusInternalServerError
	}
	for i := range removed {
		m.afterWrite(ctx, &removed[i].target, nil, removed[i].count)
	}
	return http.StatusOK
}

func claimDelivery(ctx context.Context, q querier, provider, id string) (bool, error) {
	tag, err := q.Exec(ctx, `INSERT INTO connector_webhook_deliveries (provider, delivery_id, received_at)
 VALUES ($1, $2, NOW()) ON CONFLICT (provider, delivery_id) DO NOTHING`, provider, id)
	return tag.RowsAffected() > 0, err
}
