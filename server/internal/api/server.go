// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package api is the HTTP layer: routing, middleware and handlers.
package api

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus/promhttp"

	"github.com/memrohq/memro/server/config"
	"github.com/memrohq/memro/server/extension"
	"github.com/memrohq/memro/server/internal/auth"
	"github.com/memrohq/memro/server/internal/connectors"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/email"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/filestore"
	"github.com/memrohq/memro/server/internal/metrics"
	"github.com/memrohq/memro/server/internal/push"
	"github.com/memrohq/memro/server/internal/store"
)

type Server struct {
	requests requestLog // authenticated requests not yet written to request_log
	cfg      config.Config
	store    *store.Store
	engine   *engine.Engine
	embed    *embed.Provider
	indexer  engine.Indexer
	files    *filestore.Local
	email    *email.Sender
	replay   *auth.ReplayCache
	meter    extension.UsageMeter
	quota    extension.QuotaPolicy
	extra    map[string]http.Handler

	connectors     *connectors.Manager
	ipLimiter      *RateLimiter
	agentLimiter   *RateLimiter
	sessionLimiter *RateLimiter
	urgentLimiter  *RateLimiter // urgent messages per sender (#366)
	// coordinationLimiter caps one key's coordination calls across all its sessions.
	coordinationLimiter *RateLimiter
	otpLimiter          *RateLimiter // sign-in codes requested per email
	verifyLimiter       *RateLimiter // code guesses per requester IP
	identityLimiter     *RateLimiter // agents registered per client address
	pairLimiter         *RateLimiter // QR pairing codes per person and redeems per address (#352)
	inviteLimiter       *RateLimiter // invitation emails per organisation per day
	inviteToLimiter     *RateLimiter // invitation emails per address per day
	meeLimiters         map[string]*RateLimiter
	promHandler         http.Handler

	push   *push.FCM // nil when no Firebase account is configured
	auth   authCache
	stream *broker
	stuck  StuckConfig

	lookupTXT    func(ctx context.Context, name string) ([]string, error)
	signInCodes  extension.SignInCodes
	taskBundles  extension.TaskBundles
	accountGuard extension.AccountGuard

	suspMu sync.Mutex
	susp   map[string]suspension // suspended accounts, see suspended()

	v1LogMu  sync.Mutex
	v1Logged map[string]time.Time
}

type Deps struct {
	Config  config.Config
	Store   *store.Store
	Engine  *engine.Engine
	Embed   *embed.Provider
	Indexer engine.Indexer
	Files   *filestore.Local
	Email   *email.Sender

	// Stuck is opt-in. NewServer never starts a background worker.
	Stuck StuckConfig

	// Optional extension points; nil uses the community defaults.
	Usage  extension.UsageMeter
	Quota  extension.QuotaPolicy
	Routes map[string]http.Handler // extra unauthenticated routes, e.g. billing webhooks
	// SignInCodes gives chosen accounts a fixed sign-in code instead of an emailed one.
	SignInCodes extension.SignInCodes
	TaskBundles extension.TaskBundles
	// AccountGuard can refuse an account deletion, e.g. while a subscription is live.
	AccountGuard extension.AccountGuard

	// Connectors syncs Slack and GitHub into memory. When nil, NewServer
	// builds one from Config whose background jobs are not started.
	Connectors *connectors.Manager

	// LookupTXT resolves DNS TXT records for domain verification; nil uses
	// the system resolver.
	LookupTXT func(ctx context.Context, name string) ([]string, error)
}

// StoreUsageMeter records usage in the tenant_usage table, and per agent
// (end user) and month in usage_monthly (ADR 0026).
func StoreUsageMeter(st *store.Store) extension.UsageMeter {
	return extension.UsageMeterFunc(func(ctx context.Context, e extension.UsageEvent) error {
		if err := st.RecordTenantUsage(ctx, e.TenantID, e.Metric, e.Value); err != nil {
			return err
		}
		return st.RecordMemberUsage(ctx, e.TenantID, e.AgentID, e.Metric, e.Value)
	})
}

func NewServer(d Deps) *Server {
	if err := d.Config.Validate(); err != nil {
		panic(err) // misconfiguration; app.Run validates this before building the server
	}
	usage, quota := d.Usage, d.Quota
	if usage == nil {
		usage = StoreUsageMeter(d.Store)
	}
	if quota == nil {
		quota = extension.PerAgentCap{Max: d.Config.MemorySoftCap}
	}
	conns := d.Connectors
	if conns == nil {
		var err error
		conns, err = connectors.New(connectors.Deps{Config: d.Config, Pool: d.Store.Pool, Store: d.Store,
			Indexer: d.Indexer, Invalidate: d.Engine.Cache().InvalidateAgent, Quota: quota, Usage: usage})
		if err != nil {
			panic(err) // misconfiguration; app.Run validates this before building the server
		}
	}
	s := &Server{
		connectors: conns,
		stuck:      d.Stuck,
		cfg:        d.Config, store: d.Store, engine: d.Engine, embed: d.Embed, indexer: d.Indexer,
		files: d.Files, email: d.Email, replay: auth.NewReplayCache(),
		meter: usage, quota: quota, extra: d.Routes, lookupTXT: d.LookupTXT, signInCodes: d.SignInCodes, taskBundles: d.TaskBundles, accountGuard: d.AccountGuard,
		ipLimiter:           NewRateLimiter(d.Config.RateLimitMax, d.Config.RateLimitWindow),
		agentLimiter:        NewRateLimiter(d.Config.RateLimitMax, d.Config.RateLimitWindow),
		sessionLimiter:      NewRateLimiter(d.Config.RateLimitMax, d.Config.RateLimitWindow),
		urgentLimiter:       NewRateLimiter(urgentMessagesPerHour, time.Hour),
		coordinationLimiter: NewRateLimiter(d.Config.RateLimitMax*coordinationSessionsPerKey, d.Config.RateLimitWindow),
		otpLimiter:          NewRateLimiter(otpCodesPerHour, time.Hour),
		verifyLimiter:       NewRateLimiter(maxOTPAttempts, time.Hour),
		pairLimiter:         NewRateLimiter(pairsPerHour, time.Hour),
		inviteLimiter:       NewRateLimiter(invitesPerDay, 24*time.Hour),
		inviteToLimiter:     NewRateLimiter(invitesPerAddressPerDay, 24*time.Hour),
		identityLimiter:     NewRateLimiter(identitiesPerHour, time.Hour),
		// Per-agent limits for the expensive cognitive endpoints.
		meeLimiters: map[string]*RateLimiter{
			"/mee/reason":  NewRateLimiter(20, time.Minute),
			"/mee/evolve":  NewRateLimiter(5, time.Minute),
			"/mee/resolve": NewRateLimiter(10, time.Minute),
		},
		promHandler: promhttp.Handler(),
	}
	if s.lookupTXT == nil {
		s.lookupTXT = net.DefaultResolver.LookupTXT
	}
	if d.Config.MetricsToken == "" {
		slog.Warn("METRICS_TOKEN is not set; /metrics and /stats/cache answer only this machine")
	}
	s.stream = &broker{pool: d.Store.Pool, onAuth: s.auth.clearLocal}
	s.auth.notify = func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := d.Store.Pool.Exec(ctx, "SELECT pg_notify($1, '')", authChannel); err != nil {
			slog.Warn("auth cache notify", "err", err)
		}
	}
	if d.Config.FCMServiceAccountJSON != "" {
		if f, err := push.NewFCM(d.Config.FCMServiceAccountJSON); err != nil {
			slog.Error("push notifications off", "err", err)
		} else {
			s.push = f
		}
	} else if d.Config.FCMProjectID != "" {
		s.push = push.NewFCMFromMetadata(d.Config.FCMProjectID)
	}
	return s
}

// Handler returns the full HTTP handler with middleware applied.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	public := func(pattern string, h http.HandlerFunc) { mux.Handle(pattern, s.chargeIP(h)) }
	protected := func(pattern string, h http.HandlerFunc) { mux.Handle(pattern, s.requireAgent(h)) }

	public("GET /health", s.health)
	public("GET /metrics", s.requireMetricsToken(s.metrics))
	public("GET /stats/cache", s.requireMetricsToken(s.cacheStats))
	public("POST /identity", s.createIdentity)
	public("GET /identity/pow", s.identityPow)
	public("GET /identity/{id}", s.getIdentity)
	public("GET /assets/{id}", s.getAsset)
	public("POST /auth/login", s.login)
	public("POST /auth/verify", s.verify)
	public("DELETE /auth/logout", s.logout)
	public("POST /auth/device/code", s.deviceCode)
	public("POST /auth/device/token", s.deviceToken)
	public("POST /auth/pair/redeem", s.redeemPairToken)
	public("GET /connectors/{provider}/callback", s.connectorCallback)
	public("POST /connectors/slack/events", s.slackEvents)
	public("POST /connectors/github/webhook", s.githubWebhook)
	public("POST /connectors/linear/webhook", s.linearWebhook)
	public("POST /connectors/sentry/webhook", s.sentryWebhook)
	public("POST /connectors/notion/webhook", s.notionWebhook)
	public("POST /connectors/jira/webhook", s.jiraWebhook)
	public("POST /connectors/gitlab/webhook", s.gitlabWebhook)

	protected("DELETE /identity/{id}", s.deleteIdentity)
	protected("GET /identity/{id}/keys", s.listAgentKeys)
	protected("POST /identity/{id}/keys", s.addAgentKey)
	protected("DELETE /identity/{id}/keys/{key}", s.revokeAgentKey)
	protected("POST /memory", s.createMemory)
	protected("POST /teams/{team_id}/memories/{id}/promote", s.shareMemoryToTeam)
	protected("POST /teams/{team_id}/memories/share", s.bulkShareMemories)
	protected("POST /memories/batch", s.createMemoriesBatch)
	protected("GET /memory/agent/{agent_id}", s.listMemories)
	protected("DELETE /memory/{id}", s.deleteMemory)
	protected("PUT /memory/{id}", s.updateMemory)
	protected("POST /memory/restore/{id}", s.restoreMemory)
	protected("GET /memory/duplicates/{id}", s.reviewDuplicates)
	protected("POST /memory/duplicates/{id}", s.reviewDuplicates)
	protected("GET /memory/history/{id}", s.memoryHistory)
	protected("GET /memory/chain/{id}", s.memoryChain)
	protected("GET /memory/graph", s.memoryGraph)
	protected("POST /memory/generate-atoms", s.generateAtoms)
	protected("POST /memory/from-file", s.memoryFromFile)
	protected("GET /export/{agent_id}", s.export)
	protected("POST /upload", s.upload)
	protected("POST /upload/image", s.uploadImage)
	protected("POST /upload/document", s.uploadDocument)
	protected("GET /rules", s.listRules)
	protected("GET /skills", s.listSkills)
	protected("PUT /skills/{name}", s.saveSkill)
	protected("GET /search", s.search)
	protected("GET /search/temporal", s.searchTemporal)
	protected("GET /stats/temporal", s.temporalStats)
	protected("GET /observability/agent", s.agentObservability)
	protected("GET /analyze/conflicts", s.analyzeConflicts)
	protected("POST /mee/reason", s.reason)
	protected("POST /mee/resolve", s.resolve)
	protected("POST /mee/evolve", s.evolve)
	protected("GET /mee/timeline/{id}", s.timeline)
	protected("GET /usage", s.usage)
	protected("POST /tenant", s.createTenant)
	protected("GET /tenant/{id}", s.getTenant)
	protected("GET /tenant/{id}/usage", s.tenantUsage)
	protected("GET /tenant/{id}/api-keys", s.listTenantKeys)
	protected("POST /tenant/{id}/api-keys", s.createTenantKey)
	protected("DELETE /tenant/{id}/api-keys/{key_id}", s.revokeTenantKey)
	protected("DELETE /end-user", s.deleteEndUser)
	protected("GET /tenant/{id}/usage/members", s.memberUsage)
	protected("GET /tenant/{id}/end-users/{agent_id}/{what}", s.viewEndUser)
	protected("GET /orgs", s.listOrgs)
	protected("GET /tenant/{id}/members", s.listMembers)
	protected("GET /tenant/{id}/sharing", s.getTeamSharing)
	protected("PUT /tenant/{id}/sharing", s.setTeamSharing)
	protected("PATCH /tenant/{id}/members/{user_id}", s.changeMember)
	protected("DELETE /tenant/{id}/members/{user_id}", s.changeMember)
	protected("POST /tenant/{id}/invites", s.inviteMember)
	protected("GET /tenant/{id}/invites", s.listInvites)
	protected("DELETE /tenant/{id}/invites/{invite_id}", s.cancelInvite)
	protected("POST /invites/accept", s.acceptInvite)
	protected("GET /orgs/discover", s.discoverOrgs)
	protected("POST /orgs", s.createOrg)
	protected("POST /orgs/{id}/join-requests", s.requestToJoin)
	protected("PATCH /tenant/{id}", s.updateOrg)
	protected("GET /tenant/{id}/join-requests", s.listJoinRequests)
	protected("POST /tenant/{id}/join-requests/{request_id}", s.decideJoinRequest)
	protected("DELETE /tenant/{id}/join-requests/{request_id}", s.decideJoinRequest)
	protected("GET /tenant/{id}/domains", s.listDomains)
	protected("POST /tenant/{id}/domains", s.claimDomain)
	protected("POST /tenant/{id}/domains/{domain}/verify", s.verifyDomain)
	protected("DELETE /tenant/{id}/domains/{domain}", s.deleteDomain)
	protected("GET /tenant/{id}/limits", s.getLimits)
	protected("PUT /tenant/{id}/limits", s.setLimits)
	protected("DELETE /tenant/{id}/limits", s.setLimits)
	protected("GET /admin/tenants", s.adminTenants)
	protected("GET /admin/overview", s.adminOverview)
	protected("GET /admin/users", s.adminUsers)
	protected("PUT /admin/staff/{user_id}", s.setStaff)
	protected("DELETE /admin/staff/{user_id}", s.setStaff)
	protected("GET /admin/users/{id}", s.adminUser)
	protected("POST /admin/users/{id}/{action}", s.adminUserAction)
	protected("DELETE /admin/users/{id}", s.adminUserAction)
	protected("GET /admin/tenants/{id}", s.adminTenant)
	protected("POST /admin/tenants/{id}/{action}", s.adminTenantAction)
	protected("DELETE /admin/tenants/{id}", s.adminTenantAction)
	protected("GET /admin/activity", s.adminActivity)
	protected("GET /admin/activation", s.adminActivation)
	protected("POST /admin/memory-projects/backfill", s.adminBackfillMemoryProjects)
	protected("POST /hooks", s.registerHook)
	protected("GET /hooks/{event_type}", s.getHooks)
	protected("DELETE /hooks", s.deleteHook)
	protected("GET /auth/whoami", s.whoami)
	protected("DELETE /account", s.deleteAccount)
	protected("GET /me/digest", s.meDigest)
	protected("GET /auth/device", s.deviceInfo)
	protected("POST /auth/device/approve", s.deviceApprove)
	protected("POST /auth/pair", s.createPairToken)
	protected("POST /auth/pair/status", s.pairTokenStatus)
	protected("GET /auth/pair/devices", s.pairedDevices)
	protected("DELETE /auth/pair/devices/{id}", s.revokePairedDevice)
	protected("POST /agent-tokens", s.createAgentToken)
	protected("GET /agent-tokens", s.listAgentTokens)
	protected("DELETE /agent-tokens/{id}", s.revokeAgentToken)
	protected("GET /api-keys", s.listAPIKeys)
	protected("POST /api-keys", s.createAPIKey)
	protected("DELETE /api-keys/{id}", s.revokeAPIKey)
	protected("GET /connectors", s.listConnectors)
	protected("POST /connectors/{provider}/authorize", s.authorizeConnector)
	protected("POST /connectors/{provider}/token", s.connectToken)
	protected("GET /connectors/{id}/sources", s.connectorSources)
	protected("PUT /connectors/{id}/sources", s.updateConnectorSources)
	protected("POST /connectors/{id}/sync", s.syncConnector)
	protected("DELETE /connectors/{id}", s.deleteConnector)
	protected("POST /coordination/claim", s.coordinationClaim)
	protected("POST /coordination/heartbeat", s.coordinationHeartbeat)
	protected("POST /coordination/release", s.coordinationRelease)
	protected("POST /coordination/handoff", s.coordinationHandoff)
	protected("GET /coordination/working-memory", s.workingMemoryGet)
	protected("POST /coordination/working-memory", s.workingMemoryAppend)
	protected("POST /coordination/working-memory/finish", s.workingMemoryFinish)
	protected("POST /coordination/check", s.coordinationCheck)
	protected("GET /coordination/active", s.coordinationActive)
	protected("GET /coordination/board", s.coordinationBoard)
	protected("GET /coordination/inbox", s.coordinationInbox)
	protected("POST /coordination/inbox/{id}/dismiss", s.coordinationInboxDismiss)
	protected("POST /coordination/intent", s.coordinationIntent)
	protected("POST /coordination/conflict-notice", s.coordinationConflictNotice)
	protected("POST /coordination/message-receipts", s.coordinationMessageReceipts)
	protected("POST /coordination/warning-receipts", s.coordinationWarningReceipts)
	protected("POST /coordination/events", s.coordinationEventsPost)
	protected("GET /coordination/events", s.coordinationEventsList)
	protected("GET /coordination/settings", s.coordinationSettingsGet)
	protected("PUT /coordination/settings", s.coordinationSettingsPut)
	protected("POST /coordination/activity", s.coordinationActivityPost)
	protected("GET /coordination/activity", s.coordinationActivityList)
	protected("GET /coordination/timeline", s.coordinationTimeline)
	protected("GET /coordination/health", s.coordinationHealth)
	protected("GET /coordination/summary", s.coordinationSummary)
	protected("GET /coordination/stream", s.coordinationStream)
	protected("GET /coordination/machines/stream", s.coordinationMachineStream)
	protected("POST /coordination/sync", s.coordinationSync)
	protected("PUT /coordination/projects/{repo_id}", s.coordinationProject)
	protected("PUT /coordination/projects/{repo_id}/members/{user_id}", s.coordinationProjectMember)
	protected("DELETE /coordination/projects/{repo_id}/members/{user_id}", s.coordinationProjectMember)
	protected("GET /coordination/projects/{repo_id}/ownership", s.coordinationOwnership)
	protected("PUT /coordination/projects/{repo_id}/ownership", s.coordinationOwnership)
	protected("DELETE /coordination/projects/{repo_id}/ownership", s.coordinationOwnership)
	protected("POST /coordination/projects/{repo_id}/ownership/import/{action}", s.coordinationOwnershipCodeownersImport)
	protected("GET /coordination/projects/{repo_id}/availability", s.coordinationProjectAvailability)
	protected("PUT /coordination/projects/{repo_id}/availability", s.coordinationProjectAvailability)
	protected("GET /coordination/projects/{repo_id}/handoffs", s.coordinationPersonHandoff)
	protected("POST /coordination/projects/{repo_id}/handoffs", s.coordinationPersonHandoff)
	protected("POST /coordination/commands", s.coordinationCommandCreate)
	protected("GET /coordination/commands", s.coordinationCommandPoll)
	protected("POST /coordination/commands/receipt", s.coordinationCommandReceipt)
	protected("GET /coordination/tasks", s.coordinationTasks)
	protected("POST /coordination/tasks", s.coordinationTasks)
	protected("POST /coordination/tasks/overlaps", s.coordinationTaskOverlaps)
	protected("GET /coordination/tasks/graph", s.coordinationTaskGraph)
	protected("PUT /coordination/tasks/{id}", s.coordinationTaskUpdate)
	protected("GET /coordination/tasks/{id}", s.coordinationTaskGet)
	protected("POST /coordination/tasks/{id}/claim", s.coordinationTaskClaim)
	protected("POST /coordination/tasks/{id}/attempts/{attempt_id}/heartbeat", s.coordinationTaskHeartbeat)
	protected("POST /coordination/tasks/{id}/transition", s.coordinationTaskTransition)
	protected("POST /coordination/tasks/{id}/question", s.coordinationTaskQuestion)
	protected("POST /coordination/tasks/{id}/answer", s.coordinationTaskAnswer)
	protected("POST /coordination/tasks/{id}/review", s.coordinationTaskReview)
	protected("GET /coordination/tasks/{id}/recover", s.coordinationTaskRecoveryPreview)
	protected("POST /coordination/tasks/{id}/recover", s.coordinationTaskRecover)
	protected("POST /coordination/tasks/{id}/land", s.coordinationTaskLand)
	protected("POST /coordination/tasks/{id}/finish", s.coordinationTaskFinish)
	protected("POST /coordination/tasks/{id}/verify", s.coordinationTaskVerify)
	protected("GET /coordination/tasks/{id}/events", s.coordinationTaskEvents)
	public("GET /coordination/tasks/{id}/attempts/{attempt_id}/bundle", s.coordinationTaskBundle)
	protected("POST /coordination/workers", s.coordinationWorkerRegister)
	protected("GET /coordination/workers", s.coordinationWorkersList)
	protected("GET /coordination/spend/limits", s.coordinationSpendLimits)
	protected("PUT /coordination/spend/limits", s.coordinationSpendLimits)
	protected("GET /coordination/spend/today", s.coordinationSpendToday)
	protected("POST /coordination/spend/check", s.coordinationSpendCheck)
	protected("POST /coordination/spend/report", s.coordinationSpendReport)
	protected("POST /coordination/spend/reserve", s.coordinationSpendReserve)
	protected("POST /coordination/spend/release", s.coordinationSpendRelease)
	protected("POST /coordination/workers/budget", s.coordinationWorkerBudget)
	protected("GET /coordination/workers/budget", s.coordinationWorkerBudgets)
	protected("POST /devices", s.registerDevice)
	protected("DELETE /devices", s.unregisterDevice)
	protected("PUT /devices/quiet-hours", s.setQuietHours)

	for pattern, h := range s.extra {
		mux.Handle(pattern, s.chargeIP(h))
	}

	var h http.Handler = mux
	h = s.forgetCredentials(h)
	h = s.limitBody(h)
	h = s.rateLimitIP(h)
	h = s.cors(h)
	h = observe(h)
	return recoverPanics(h)
}

// --- Request context ------------------------------------------------------------

type Agent struct {
	ID       string
	UserID   *uuid.UUID
	TenantID uuid.UUID
	// Via records how the request authenticated: "session" (dashboard),
	// "api_key" (memro_sk_...) or "signature" (ed25519).
	Via string
	// KeyID is the API key used, when Via is "api_key".
	KeyID *uuid.UUID
	// SigningKey and KeyRole are the agent key that signed the request and its
	// role ("signing" or "recovery"), when Via is "signature" (ADR 0013).
	SigningKey string
	KeyRole    string
	// EndUser is the customer's own user ID, when a tenant-wide key acts
	// for one of its end users (ADR 0025).
	EndUser string
	// RunClaims is set only for a short-lived task token signed by Memro Cloud.
	RunClaims *workspaceRunClaims
	// AgentToken is set when a launcher's agent token authenticated the
	// request (ADR 0055): the key is its launcher's, the session is fixed.
	AgentToken *store.AgentToken
	// Preserve the key's original binding even when membership has ended.
	// The phone board must never substitute personal data for a team key.
	teamKey bool
	// Team is set when a team key's person is still a member (ADR 0045), with
	// their role there; the key acts as personal otherwise.
	Team     *domain.TeamScope
	TeamRole string
}

type ctxKey int

const (
	agentKey ctxKey = iota
	bodyKey
)

func agentFrom(r *http.Request) Agent { return r.Context().Value(agentKey).(Agent) }

// body returns the request body that auth already read and verified.
func body(r *http.Request) []byte {
	if b, ok := r.Context().Value(bodyKey).([]byte); ok {
		return b
	}
	return nil
}

// --- Middleware -----------------------------------------------------------------

func (s *Server) requireAgent(next http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		agent, raw, status, msg := s.authenticate(r)
		if status != 0 {
			// Only failed credentials use up the address's limit (see rateLimitIP).
			if ipDeferred(r) && !s.ipLimiter.Allow(s.clientIP(r)) {
				metrics.RateLimitHits.Inc()
				httpError(w, http.StatusTooManyRequests, "Rate limit exceeded")
				return
			}
			httpError(w, status, msg)
			return
		}
		if agent.AgentToken != nil && !agentTokenRoute(r, raw, agent.AgentToken.Session) {
			httpError(w, http.StatusForbidden, "An agent token can use memory, rules and coordination only")
			return
		}
		if agent.Via == "workspace_run" && !workspaceRunRequestAllowed(r, raw, agent.RunClaims) {
			httpError(w, http.StatusForbidden, "Hosted run token is not allowed to access this endpoint or resource")
			return
		}
		// A suspended person or organisation can do nothing (ADR 0029).
		if is, reason := s.suspended(r.Context(), agent); is {
			msg := "This account is suspended. Contact Memro."
			if reason != "" {
				msg = "This account is suspended (" + reason + "). Contact Memro."
			}
			w.Header().Set("Memro-Account", "suspended")
			httpError(w, http.StatusForbidden, msg)
			return
		}
		// A recovery key may only manage keys (ADR 0013).
		if agent.KeyRole == store.KeyRecovery && !keyManagementRoutes[r.Pattern] {
			httpError(w, http.StatusForbidden, "A recovery key can only manage the agent's keys")
			return
		}
		key := agentRateLimitKey(agent.ID, r.Pattern, "")
		if strings.HasPrefix(r.URL.Path, "/coordination/") {
			// Every agent on a key claims on every edit, so each session gets its
			// own allowance; the key as a whole is capped at coordinationSessionsPerKey times that.
			var req struct {
				SessionID string `json:"session_id"`
			}
			_ = json.Unmarshal(raw, &req)
			sessionKey := agentRateLimitKey(agent.ID, r.Pattern, coordinationSession(r, agent, req.SessionID))
			if !s.sessionLimiter.AllowSession(sessionKey) {
				writeRateLimit(w, s.sessionLimiter, sessionKey)
				metrics.RateLimitHits.Inc()
				httpError(w, http.StatusTooManyRequests, "Rate limit exceeded for this endpoint")
				return
			}
			if !s.coordinationLimiter.Allow(key) {
				writeRateLimit(w, s.coordinationLimiter, key)
				metrics.RateLimitHits.Inc()
				httpError(w, http.StatusTooManyRequests, "Rate limit exceeded for this endpoint")
				return
			}
		} else {
			if !s.agentLimiter.Allow(key) {
				writeRateLimit(w, s.agentLimiter, key)
				metrics.RateLimitHits.Inc()
				httpError(w, http.StatusTooManyRequests, "Rate limit exceeded for this endpoint")
				return
			}
		}
		if l, ok := s.meeLimiters[r.URL.Path]; ok && !l.Allow(agent.ID) {
			metrics.RateLimitHits.Inc()
			httpError(w, http.StatusTooManyRequests, "Rate limit exceeded for this endpoint")
			return
		}
		ctx := context.WithValue(r.Context(), agentKey, agent)
		var teamID *uuid.UUID
		if agent.Team != nil {
			id := agent.Team.ID
			teamID = &id
		}
		ctx = db.WithRLSScope(ctx, agent.TenantID, agent.ID, teamID)
		ctx = context.WithValue(ctx, bodyKey, raw)
		r = r.WithContext(ctx)
		r.Body = io.NopCloser(bytes.NewReader(raw))
		sw := &statusWriter{ResponseWriter: w}
		started := time.Now()
		next(sw, r)
		if sw.status == 0 {
			sw.status = http.StatusOK
		}
		s.requests.record(agent, r, sw, started, time.Now())
	})
}

// authenticate accepts either a dashboard session (Authorization: Bearer) or
// an ed25519-signed agent request (X-Agent-Id / X-Signature / X-Timestamp).
// ListenForChanges starts the Postgres listener now, rather than at the first
// stream: credential changes on other instances must reach this one's auth cache.
func (s *Server) ListenForChanges() { s.stream.start() }

func (s *Server) authenticate(r *http.Request) (Agent, []byte, int, string) {
	ctx := r.Context()
	gen := s.auth.generation()
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return Agent{}, nil, http.StatusRequestEntityTooLarge, "Request body too large or unreadable"
	}

	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer "+workspaceRunTokenPrefix) {
		if s.cfg.WorkspaceRunPublicKey == "" {
			return Agent{}, nil, http.StatusUnauthorized, "Hosted run authentication is disabled"
		}
		key, err := decodeWorkspaceRunPublicKey(s.cfg.WorkspaceRunPublicKey)
		if err != nil {
			return Agent{}, nil, http.StatusUnauthorized, "Invalid hosted run token"
		}
		claims, err := verifyWorkspaceRunToken(strings.TrimPrefix(h, "Bearer "), key, time.Now())
		if err != nil {
			return Agent{}, nil, http.StatusUnauthorized, "Invalid or expired hosted run token"
		}
		userID, _ := uuid.Parse(claims.UserID)
		tenantID, _ := uuid.Parse(claims.TenantID)
		identity, err := s.store.GetIdentityByUser(ctx, userID)
		if err != nil {
			return Agent{}, nil, http.StatusInternalServerError, "Database error"
		}
		if identity == nil || identity.TenantID != tenantID {
			return Agent{}, nil, http.StatusUnauthorized, "Hosted run identity is no longer available"
		}
		return Agent{ID: identity.ID, UserID: identity.UserID, TenantID: identity.TenantID, Via: "workspace_run", RunClaims: &claims}, raw, 0, ""
	}

	// An agent token authenticates as the key that issued it (ADR 0055).
	var agentToken *store.AgentToken
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer "+agentTokenPrefix) {
		hash := auth.HashToken(strings.TrimPrefix(h, "Bearer "))
		if v, ok := s.auth.get("t:" + hash); ok {
			agentToken = v.(*store.AgentToken)
		} else if agentToken, err = s.store.AgentTokenByHash(ctx, hash); err != nil {
			return Agent{}, nil, http.StatusInternalServerError, "Database error"
		} else if agentToken != nil {
			s.auth.put("t:"+hash, agentToken, gen)
		}
		if agentToken == nil || !time.Now().Before(agentToken.ExpiresAt) {
			return Agent{}, nil, http.StatusUnauthorized, "Invalid, expired or revoked agent token"
		}
	}
	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer "+auth.APIKeyPrefix) || agentToken != nil {
		type apiKeyOwner struct {
			id              *domain.AgentIdentity
			keyID, tenantID uuid.UUID
			team            *domain.TeamScope
			teamRole        string
			teamKey         bool
		}
		hash := auth.HashToken(strings.TrimPrefix(h, "Bearer "))
		if agentToken != nil {
			hash = agentToken.ParentKeyHash
		}
		var id *domain.AgentIdentity
		var keyID, tenantID uuid.UUID
		var team *domain.TeamScope
		var teamRole string
		var teamKey bool
		if v, ok := s.auth.get("k:" + hash); ok {
			o := v.(apiKeyOwner)
			id, keyID, tenantID, team, teamRole = o.id, o.keyID, o.tenantID, o.team, o.teamRole
			teamKey = o.teamKey
		} else {
			var teamID *uuid.UUID
			if id, keyID, tenantID, teamID, err = s.store.AgentForAPIKey(ctx, hash); err != nil {
				return Agent{}, nil, http.StatusInternalServerError, "Database error"
			}
			teamKey = teamID != nil
			// Membership is checked whenever this entry is refilled (authCacheTTL),
			// so a removed person's agents lose the team within that time.
			if teamID != nil && id != nil && id.UserID != nil {
				role, scope, err := s.store.TeamAccess(ctx, *teamID, *id.UserID)
				if err != nil {
					return Agent{}, nil, http.StatusInternalServerError, "Database error"
				}
				if role != "" {
					team, teamRole = &scope, role
				}
			}
			if keyID != uuid.Nil {
				s.auth.put("k:"+hash, apiKeyOwner{id, keyID, tenantID, team, teamRole, teamKey}, gen)
			}
		}
		if keyID == uuid.Nil {
			return Agent{}, nil, http.StatusUnauthorized, "Invalid or revoked API key"
		}
		var ext string
		if id == nil && agentToken != nil {
			return Agent{}, nil, http.StatusUnauthorized, "Invalid, expired or revoked agent token"
		}
		if id == nil { // tenant-wide key: act as the end user it names (ADR 0025)
			if ext = r.Header.Get(endUserHeader); !validExternalID(ext) {
				return Agent{}, nil, http.StatusBadRequest, "Tenant keys must send " + endUserHeader + ": your user's ID (1-128 letters, digits or . _ - : @)"
			}
			lookup := s.endUser
			if r.Pattern == "DELETE /end-user" || r.Pattern == "GET /observability/agent" { // reading metrics or deleting must not provision a user
				lookup = s.store.EndUser
			}
			if id, err = lookup(ctx, tenantID, ext); err != nil {
				slog.Error("ensure end user", "err", err)
				return Agent{}, nil, http.StatusInternalServerError, "Database error"
			}
			if id == nil {
				return Agent{}, nil, http.StatusNotFound, "End user not found"
			}
		}
		a := Agent{ID: id.ID, UserID: id.UserID, TenantID: id.TenantID, Via: "api_key", KeyID: &keyID, EndUser: ext, AgentToken: agentToken}
		if ext == "" { // an end user (ADR 0025) never joins a team
			a.Team, a.TeamRole, a.teamKey = team, teamRole, teamKey
		}
		return a, raw, 0, ""
	}

	if h := r.Header.Get("Authorization"); strings.HasPrefix(h, "Bearer ") {
		type sessionOwner struct {
			expires time.Time
			id      *domain.AgentIdentity
		}
		hash := auth.HashToken(strings.TrimPrefix(h, "Bearer "))
		v, ok := s.auth.get("s:" + hash)
		if !ok {
			ses, err := s.store.GetSessionByTokenHash(ctx, hash)
			if err != nil {
				return Agent{}, nil, http.StatusInternalServerError, "Database error"
			}
			if ses == nil {
				return Agent{}, nil, http.StatusUnauthorized, "Invalid session token"
			}
			id, err := s.store.GetIdentityByUser(ctx, ses.UserID)
			if err != nil {
				return Agent{}, nil, http.StatusInternalServerError, "Database error"
			}
			if id == nil {
				return Agent{}, nil, http.StatusUnauthorized, "No agent associated with this user"
			}
			v = sessionOwner{ses.ExpiresAt, id}
			s.auth.put("s:"+hash, v, gen)
		}
		o := v.(sessionOwner)
		if time.Now().After(o.expires) {
			return Agent{}, nil, http.StatusUnauthorized, "Session expired"
		}
		return Agent{ID: o.id.ID, UserID: o.id.UserID, TenantID: o.id.TenantID, Via: "session"}, raw, 0, ""
	}

	agentID, sig, ts := r.Header.Get("X-Agent-Id"), r.Header.Get("X-Signature"), r.Header.Get("X-Timestamp")
	if agentID == "" {
		return Agent{}, nil, http.StatusUnauthorized, "Missing X-Agent-Id or Authorization header"
	}
	if sig == "" {
		return Agent{}, nil, http.StatusUnauthorized, "Missing X-Signature header"
	}
	if len(sig) != 128 {
		return Agent{}, nil, http.StatusUnauthorized, "Invalid signature"
	}
	sigBytes, err := hex.DecodeString(sig)
	if err != nil {
		return Agent{}, nil, http.StatusUnauthorized, "Invalid signature"
	}
	canonicalSig := hex.EncodeToString(sigBytes)
	if ts == "" {
		return Agent{}, nil, http.StatusUnauthorized, "Missing X-Timestamp header"
	}
	if err := auth.CheckTimestamp(ts, time.Now()); err != nil {
		if errors.Is(err, auth.ErrExpired) {
			return Agent{}, nil, http.StatusUnauthorized, "Request timestamp expired"
		}
		return Agent{}, nil, http.StatusUnauthorized, "Invalid X-Timestamp"
	}
	if _, err := auth.ParsePublicKey(agentID); err != nil {
		return Agent{}, nil, http.StatusUnauthorized, "Invalid X-Agent-Id"
	}
	// The key that signed: X-Key-Id, or the agent ID itself (its original
	// key), which is how every request was signed before ADR 0013.
	keyHex := r.Header.Get("X-Key-Id")
	if keyHex == "" {
		keyHex = agentID
	}
	pub, err := auth.ParsePublicKey(keyHex)
	if err != nil {
		return Agent{}, nil, http.StatusUnauthorized, "Invalid X-Key-Id"
	}
	type signerOwner struct {
		identity *domain.AgentIdentity
		role     string
	}
	var identity *domain.AgentIdentity
	var role string
	if v, ok := s.auth.get("g:" + agentID + "/" + keyHex); ok {
		o := v.(signerOwner)
		identity, role = o.identity, o.role
	} else {
		if identity, err = s.store.GetIdentity(ctx, agentID); err != nil {
			return Agent{}, nil, http.StatusInternalServerError, "Database error"
		}
		if identity == nil {
			return Agent{}, nil, http.StatusUnauthorized, "Agent identity not registered"
		}
		if role, err = s.store.ActiveKeyRole(ctx, agentID, keyHex); err != nil {
			return Agent{}, nil, http.StatusInternalServerError, "Database error"
		}
		if role == "" {
			return Agent{}, nil, http.StatusUnauthorized, "This key is not an active key of the agent"
		}
		s.auth.put("g:"+agentID+"/"+keyHex, signerOwner{identity, role}, gen)
	}

	switch r.Header.Get("X-Signature-Version") {
	case "2":
		payload := auth.PayloadV2(ts, r.Method, r.URL.RequestURI(), raw)
		if auth.VerifyBytes(pub, payload, sigBytes) != nil {
			return Agent{}, nil, http.StatusUnauthorized, "Invalid signature"
		}
		if !s.replay.Use(canonicalSig, time.Now()) {
			return Agent{}, nil, http.StatusUnauthorized, "Request already used"
		}
	case "", "1":
		if !s.cfg.AllowLegacySignatures {
			return Agent{}, nil, http.StatusUnauthorized, "Legacy signatures are disabled; send X-Signature-Version: 2"
		}
		if auth.VerifyBytes(pub, auth.PayloadV1(ts, raw), sigBytes) != nil {
			return Agent{}, nil, http.StatusUnauthorized, "Invalid signature"
		}
		if !s.replay.Use(sig, time.Now()) {
			return Agent{}, nil, http.StatusUnauthorized, "Request already used"
		}
		metrics.LegacySignatureRequests.Inc()
		s.logLegacyV1(agentID)
	default:
		return Agent{}, nil, http.StatusUnauthorized, "Unsupported X-Signature-Version"
	}
	return Agent{ID: identity.ID, UserID: identity.UserID, TenantID: identity.TenantID, Via: "signature",
		SigningKey: keyHex, KeyRole: role}, raw, 0, ""
}

func (s *Server) logLegacyV1(agentID string) {
	s.v1LogMu.Lock()
	defer s.v1LogMu.Unlock()
	if s.v1Logged == nil {
		s.v1Logged = make(map[string]time.Time)
	}
	now := time.Now()
	if last, ok := s.v1Logged[agentID]; !ok || now.Sub(last) >= time.Hour {
		s.v1Logged[agentID] = now
		slog.Info("accepted request with legacy v1 signature", "agent_id", agentID)
	}
	if len(s.v1Logged) > 10_000 {
		for k, exp := range s.v1Logged {
			if now.Sub(exp) >= 2*time.Hour {
				delete(s.v1Logged, k)
			}
		}
	}
}

// signedWebhooks are authenticated by the sender's HMAC signature and
// arrive from a few provider addresses shared by every customer, so the
// per-IP limit would drop legitimate deliveries.
var signedWebhooks = map[string]bool{
	"/connectors/slack/events":   true,
	"/connectors/github/webhook": true,
	"/connectors/linear/webhook": true,
	"/connectors/sentry/webhook": true,
	"/connectors/notion/webhook": true,
	"/connectors/jira/webhook":   true,
	"/connectors/gitlab/webhook": true,
}

type ipDeferredKeyType struct{}

var ipDeferredKey ipDeferredKeyType

func ipDeferred(r *http.Request) bool { return r.Context().Value(ipDeferredKey) != nil }

// rateLimitIP limits requests per client address. A request carrying
// credentials is counted later instead: on a protected route only if its
// credentials fail (requireAgent), so a customer's backend or a machine running
// hundreds of agents isn't held to one address's limit, and a burst of valid
// requests can't trip it before any are checked; on any other route always
// (chargeIP), so adding a credential header never skips the limit.
func (s *Server) rateLimitIP(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.ipLimiter != nil && (r.Header.Get("Authorization") != "" || r.Header.Get("X-Agent-Id") != "") {
			next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), ipDeferredKey, true)))
			return
		}
		metricsExempt := (r.URL.Path == "/metrics" || r.URL.Path == "/stats/cache") && s.cfg.MetricsToken != "" && s.validMetricsToken(r)
		if r.URL.Path != "/health" && !metricsExempt && !signedWebhooks[r.URL.Path] && s.ipLimiter != nil && !s.ipLimiter.Allow(s.clientIP(r)) {
			metrics.RateLimitHits.Inc()
			httpError(w, http.StatusTooManyRequests, "Rate limit exceeded")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// chargeIP counts a deferred request (see rateLimitIP) against its address on
// routes that don't authenticate through requireAgent.
func (s *Server) chargeIP(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		metricsExempt := (r.URL.Path == "/metrics" || r.URL.Path == "/stats/cache") && s.cfg.MetricsToken != "" && s.validMetricsToken(r)
		if ipDeferred(r) && r.URL.Path != "/health" && !metricsExempt && !signedWebhooks[r.URL.Path] && !s.ipLimiter.Allow(s.clientIP(r)) {
			metrics.RateLimitHits.Inc()
			httpError(w, http.StatusTooManyRequests, "Rate limit exceeded")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) limitBody(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, s.cfg.MaxBodyBytes)
		next.ServeHTTP(w, r)
	})
}

func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		h := w.Header()
		switch {
		case len(s.cfg.AllowedOrigins) == 0:
			h.Set("Access-Control-Allow-Origin", "*")
		case origin != "" && slices.Contains(s.cfg.AllowedOrigins, origin):
			h.Set("Access-Control-Allow-Origin", origin)
			h.Add("Vary", "Origin")
		}
		h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		h.Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Agent-Id, X-Key-Id, X-Signature, X-Timestamp, X-Signature-Version")
		h.Set("Access-Control-Max-Age", "600")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

type statusWriter struct {
	http.ResponseWriter
	status        int
	searchMatched *bool // nil when no successful search result was observed
}

func (w *statusWriter) WriteHeader(code int) {
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

// Unwrap lets http.ResponseController reach the real writer (flushing a stream).
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

func observe(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		next.ServeHTTP(sw, r)
		if sw.status == 0 {
			sw.status = http.StatusOK
		}
		route := r.Pattern
		if route == "" {
			route = "unmatched"
		}
		code := strconv.Itoa(sw.status)
		metrics.HTTPRequestSeconds.WithLabelValues(route, code).Observe(time.Since(start).Seconds())
		if sw.status >= 400 {
			metrics.HTTPErrors.WithLabelValues(code).Inc()
		}
		if r.URL.Path != "/health" && r.URL.Path != "/metrics" && r.URL.Path != "/stats/cache" {
			slog.Info("request", "method", r.Method, "path", r.URL.Path, "status", sw.status, "ms", time.Since(start).Milliseconds())
		}
	})
}

func recoverPanics(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if v := recover(); v != nil {
				if v == http.ErrAbortHandler {
					panic(v)
				}
				slog.Error("panic", "err", v, "stack", string(debug.Stack()))
				httpError(w, http.StatusInternalServerError, "Internal server error")
			}
		}()
		next.ServeHTTP(w, r)
	})
}

// clientIP returns the caller's address. Behind a trusted proxy it prefers
// X-Real-IP, which the proxy sets itself, and otherwise the last
// X-Forwarded-For entry, the one the proxy appended. Earlier entries come
// from the client and can be forged.
func (s *Server) clientIP(r *http.Request) string {
	if s.cfg.TrustProxyHeaders {
		// Read only the header this proxy is known to set: a client can send the other.
		if s.cfg.ProxyIPHeader != "x-forwarded-for" {
			if real := strings.TrimSpace(r.Header.Get("X-Real-Ip")); real != "" {
				return real
			}
		}
		if fwd := r.Header.Get("X-Forwarded-For"); fwd != "" {
			parts := strings.Split(fwd, ",")
			if last := strings.TrimSpace(parts[len(parts)-1]); last != "" {
				return last
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// --- Rate limiter ---------------------------------------------------------------

// RateLimiter is a fixed-window counter per key.
type RateLimiter struct {
	mu         sync.Mutex
	max        int
	maxEntries int
	window     time.Duration
	nextSweep  time.Time
	hits       map[string]*window
}

type window struct {
	start time.Time
	count int
}

func NewRateLimiter(max int, w time.Duration) *RateLimiter {
	return &RateLimiter{max: max, maxEntries: 50_000, window: w, hits: map[string]*window{}}
}

func agentRateLimitKey(agentID, routePattern, session string) string {
	key := agentID + ":" + routePattern
	if session == "" {
		return key
	}
	if len(session) > 128 {
		sum := sha256.Sum256([]byte(session))
		session = "sha256:" + hex.EncodeToString(sum[:])
	}
	return key + ":" + session
}

func writeRateLimit(w http.ResponseWriter, limiter *RateLimiter, key string) {
	seconds := int((limiter.RetryAfter(key) + time.Second - 1) / time.Second)
	if seconds < 1 {
		seconds = 1
	}
	w.Header().Set("Retry-After", strconv.Itoa(seconds))
}

func (l *RateLimiter) RetryAfter(key string) time.Duration {
	l.mu.Lock()
	defer l.mu.Unlock()
	w, ok := l.hits[key]
	if !ok {
		return time.Second
	}
	remaining := l.window - time.Since(w.start)
	if remaining < time.Second {
		return time.Second
	}
	return remaining
}

func (l *RateLimiter) Allow(key string) bool {
	return l.allow(key, false)
}

// AllowSession applies the session-level limit while capacity is available.
// A new session key is allowed without tracking when the shared map is full;
// callers must still apply their separate agent-wide limiter.
func (l *RateLimiter) AllowSession(key string) bool {
	return l.allow(key, true)
}

func (l *RateLimiter) allow(key string, skipWhenFull bool) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	w, ok := l.hits[key]
	if !ok {
		if len(l.hits) >= l.maxEntries && !now.Before(l.nextSweep) {
			for k, entry := range l.hits {
				if now.Sub(entry.start) >= l.window {
					delete(l.hits, k)
				}
			}
			l.nextSweep = now.Add(time.Second)
		}
		if len(l.hits) >= l.maxEntries {
			return skipWhenFull
		}
		l.hits[key] = &window{start: now, count: 1}
		return true
	}
	if now.Sub(w.start) >= l.window {
		l.hits[key] = &window{start: now, count: 1}
		return true
	}
	if w.count >= l.max {
		return false
	}
	w.count++
	return true
}

// validMetricsToken: the configured token, or with none set only this machine
// itself (an open /metrics describes every route and the cache to anyone).
func (s *Server) validMetricsToken(r *http.Request) bool {
	if s.cfg.MetricsToken == "" {
		// A reverse proxy on the same machine is loopback too: a forwarded request isn't local.
		for _, h := range []string{"X-Forwarded-For", "X-Real-Ip", "Forwarded"} {
			if r.Header.Get(h) != "" {
				return false
			}
		}
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		ip := net.ParseIP(host)
		return err == nil && ip != nil && ip.IsLoopback()
	}
	authHeader := r.Header.Get("Authorization")
	expected := "Bearer " + s.cfg.MetricsToken
	return subtle.ConstantTimeCompare([]byte(authHeader), []byte(expected)) == 1
}

func (s *Server) requireMetricsToken(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.validMetricsToken(r) {
			w.Header().Set("WWW-Authenticate", `Bearer realm="metrics"`)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next(w, r)
	}
}

func (s *Server) metrics(w http.ResponseWriter, r *http.Request) {
	h := s.promHandler
	if h == nil {
		h = promhttp.Handler()
	}
	h.ServeHTTP(w, r)
}

// --- Responses ------------------------------------------------------------------

// httpError writes a plain-text error, matching the Rust backend's format.
// serverError logs what went wrong and tells the client only msg: database and
// upstream error text can name tables, hosts and other tenants' data.
func serverError(w http.ResponseWriter, err error, msg string) {
	slog.Error(msg, "err", err)
	httpError(w, http.StatusInternalServerError, msg)
}

func httpError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, msg)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func decodeJSON(raw []byte, v any) error {
	if len(bytes.TrimSpace(raw)) == 0 {
		return errors.New("empty request body")
	}
	if err := json.Unmarshal(raw, v); err != nil {
		return fmt.Errorf("Invalid JSON: %w", err)
	}
	return nil
}

func readJSON(r *http.Request, v any) error {
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return errors.New("request body too large or unreadable")
	}
	return decodeJSON(raw, v)
}

func strPtr(s string) *string { return &s }
