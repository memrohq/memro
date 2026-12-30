// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package extension defines interfaces a Memro distribution can plug in to
// customise server behaviour without forking it: usage metering, quotas,
// sign-in codes, account deletion, and hosted task bundle export.
package extension

import (
	"context"
	"errors"
	"fmt"
	"io"

	"github.com/google/uuid"
)

// Usage metrics recorded by the server.
const (
	MetricMemoriesStored   = "memories_stored"
	MetricMemoriesSearched = "memories_searched"

	// Metrics a UsageGate is asked about before an action, and recorded after it.
	MetricQueries      = "queries"       // search, temporal search, reason, conflict analysis, atom generation: 1 each
	MetricIngestBytes  = "ingest_bytes"  // size of each uploaded file
	MetricStoredTokens = "stored_tokens" // estimated tokens of memory text written (see EstimateTokens)

	// Model usage, reported per end user (ADR 0026). Embedding tokens are
	// stored_tokens plus query_tokens.
	MetricQueryTokens        = "query_tokens"         // estimated tokens of each search query
	MetricVisionInputTokens  = "vision_input_tokens"  // image analysis, as reported by the model
	MetricVisionOutputTokens = "vision_output_tokens" //
)

// EstimateTokens approximates the tokens in text as one per four bytes,
// rounded up. It is the amount used for MetricStoredTokens.
func EstimateTokens(text string) int64 { return int64((len(text) + 3) / 4) }

// UsageEvent is one billable or reportable action.
type UsageEvent struct {
	TenantID uuid.UUID
	AgentID  string
	Metric   string
	Value    int64
}

// UsageMeter records usage. Record is called on the request path, so
// implementations should be fast or hand events off asynchronously.
type UsageMeter interface {
	Record(ctx context.Context, e UsageEvent) error
}

// UsageMeterFunc adapts a function to UsageMeter.
type UsageMeterFunc func(ctx context.Context, e UsageEvent) error

func (f UsageMeterFunc) Record(ctx context.Context, e UsageEvent) error { return f(ctx, e) }

// MultiMeter sends each event to every meter and returns the first error.
func MultiMeter(meters ...UsageMeter) UsageMeter {
	return UsageMeterFunc(func(ctx context.Context, e UsageEvent) error {
		var first error
		for _, m := range meters {
			if err := m.Record(ctx, e); err != nil && first == nil {
				first = err
			}
		}
		return first
	})
}

// ErrQuotaExceeded is returned (possibly wrapped) by QuotaPolicy when a
// write would exceed the caller's limits. Its message is shown to the client.
var ErrQuotaExceeded = errors.New("quota exceeded")

// QuotaError carries a client-facing message and unwraps to ErrQuotaExceeded.
type QuotaError struct{ Message string }

func (e *QuotaError) Error() string { return e.Message }
func (e *QuotaError) Unwrap() error { return ErrQuotaExceeded }

// QuotaPolicy decides whether an agent may store more memories.
// current is the agent's memory count; adding is how many the request adds.
type QuotaPolicy interface {
	AllowMemoryWrite(ctx context.Context, tenantID uuid.UUID, agentID string, current, adding int) error
	// SoftLimit is the per-agent memory limit reported to clients (0 = none).
	SoftLimit(ctx context.Context, tenantID uuid.UUID, agentID string) int
}

// UsageGate is an optional extension of QuotaPolicy. When the configured
// QuotaPolicy also implements it, the server calls AllowUsage before each
// counted action (see the Metric* constants) and refuses the request with 403
// and the error's message when it returns an error wrapping ErrQuotaExceeded.
// It only decides: the server records a UsageEvent with the same metric and
// amount after the action succeeds. agentID is always the caller's own agent.
type UsageGate interface {
	AllowUsage(ctx context.Context, tenantID uuid.UUID, agentID, metric string, amount int64) error
}

// UnclaimedCapExemption is an optional extension of QuotaPolicy. The server
// caps agents nobody has claimed (UNCLAIMED_MAX_MEMORIES,
// UNCLAIMED_MAX_FILE_BYTES; memro ADR 0013); when the QuotaPolicy also
// implements this, agents it exempts skip those caps, for example because
// they paid for a plan. The policy's own limits still apply. agentID is
// always the caller's own agent.
type UnclaimedCapExemption interface {
	ExemptFromUnclaimedCaps(ctx context.Context, tenantID uuid.UUID, agentID string) bool
}

// PerAgentCap allows up to Max memories per agent; Max <= 0 means unlimited.
type PerAgentCap struct{ Max int }

func (c PerAgentCap) AllowMemoryWrite(_ context.Context, _ uuid.UUID, _ string, current, adding int) error {
	if c.Max > 0 && current+adding > c.Max {
		return &QuotaError{Message: fmt.Sprintf("Memory soft cap reached (%d/agent). Remove an old memory or ask the account owner to raise the limit.", c.Max)}
	}
	return nil
}

func (c PerAgentCap) SoftLimit(context.Context, uuid.UUID, string) int { return c.Max }

// SignInCodes lets a distribution give chosen accounts a fixed sign-in code
// instead of an emailed one, e.g. a demo account for an app store's reviewers,
// who can't receive the email. The code still goes through the usual checks:
// expiry, the attempt limit, single use.
type SignInCodes interface {
	// FixedCode returns the account's code and true to skip the email, or false
	// to email a random code as usual. email is lower-case and trimmed.
	FixedCode(email string) (code string, ok bool)
}

// AccountGuard decides whether a person may delete their account now. It
// returns "" to allow it, or a message for them saying what to do first, e.g.
// cancel their subscription.
type AccountGuard interface {
	BlockDeletion(ctx context.Context, userID uuid.UUID) (reason string, err error)
}

// TaskBundles supplies an approved, attempt-scoped hosted-workspace commit as
// a git bundle. The API server owns token issuance, authorization and fencing;
// a distribution supplies only the bundle bytes.
type TaskBundles interface {
	Bundle(ctx context.Context, taskID, attemptID string, base, commit string) (io.ReadCloser, error)
}
