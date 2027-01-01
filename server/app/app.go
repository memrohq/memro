// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package app builds and runs the Memro server. The community binary
// (cmd/memro-api) calls Run with no options; other distributions, such as
// Memro Cloud, pass options to plug in their own metering, quotas and routes.
package app

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/memrohq/memro/server/config"
	"github.com/memrohq/memro/server/extension"
	"github.com/memrohq/memro/server/internal/api"
	"github.com/memrohq/memro/server/internal/connectors"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/email"
	"github.com/memrohq/memro/server/internal/embed"
	"github.com/memrohq/memro/server/internal/engine"
	"github.com/memrohq/memro/server/internal/filestore"
	"github.com/memrohq/memro/server/internal/indexer"
	"github.com/memrohq/memro/server/internal/store"
	"github.com/memrohq/memro/server/migrations"
)

type options struct {
	usage        extension.UsageMeter
	quota        extension.QuotaPolicy
	routes       map[string]http.Handler
	onStart      []func(context.Context, *pgxpool.Pool) error
	codes        extension.SignInCodes
	taskBundles  extension.TaskBundles
	accountGuard extension.AccountGuard
}

// Option customises the server.
type Option func(*options)

// WithUsageMeter replaces the default meter, which writes to tenant_usage.
// Use extension.MultiMeter to keep the default alongside your own.
func WithUsageMeter(m extension.UsageMeter) Option { return func(o *options) { o.usage = m } }

// WithQuota replaces the default per-agent memory cap (MEMORY_SOFT_CAP).
func WithQuota(q extension.QuotaPolicy) Option { return func(o *options) { o.quota = q } }

// WithRoute mounts an extra handler that bypasses agent authentication,
// e.g. "POST /billing/webhook". Patterns use net/http ServeMux syntax.
func WithRoute(pattern string, h http.Handler) Option {
	return func(o *options) {
		if o.routes == nil {
			o.routes = map[string]http.Handler{}
		}
		o.routes[pattern] = h
	}
}

// WithSignInCodes gives the accounts c names a fixed sign-in code instead of an emailed one.
func WithSignInCodes(c extension.SignInCodes) Option { return func(o *options) { o.codes = c } }

// WithTaskBundles supplies authenticated hosted-workspace task exports.
// When absent, bundle export returns 501 not_available.
func WithTaskBundles(b extension.TaskBundles) Option { return func(o *options) { o.taskBundles = b } }

// WithAccountGuard lets g refuse account deletions (DELETE /account). A
// distribution with paid plans or its own per-person data needs one.
func WithAccountGuard(g extension.AccountGuard) Option {
	return func(o *options) { o.accountGuard = g }
}

// OnStart runs fn after migrations, before the server accepts requests.
// Distributions use it for their own migrations or background workers.
func OnStart(fn func(ctx context.Context, pool *pgxpool.Pool) error) Option {
	return func(o *options) { o.onStart = append(o.onStart, fn) }
}

// StoreUsageMeter returns the default meter for the given pool, for
// combining with a custom meter via extension.MultiMeter.
func StoreUsageMeter(pool *pgxpool.Pool) extension.UsageMeter {
	return api.StoreUsageMeter(store.New(pool))
}

// Run starts the server and blocks until ctx is cancelled or the listener
// fails, then shuts down gracefully.
func Run(ctx context.Context, cfg config.Config, opts ...Option) error {
	var o options
	for _, opt := range opts {
		opt(&o)
	}
	if err := cfg.Validate(); err != nil {
		return err
	}
	if cfg.DatabaseURL == "" {
		return errors.New("DATABASE_URL must be set")
	}

	pool, err := db.Open(ctx, cfg.DatabaseURL, cfg.DBMaxConns, cfg.DBMinConns)
	if err != nil {
		return err
	}
	defer pool.Close()
	slog.Info("database connected", "max_conns", cfg.DBMaxConns)

	if cfg.MigrateOnStartup {
		if err := migrate(ctx, cfg, pool); err != nil {
			return err
		}
		slog.Info("migrations up to date")
	}
	if err := db.CheckRuntimeRLS(ctx, pool); err != nil {
		if cfg.RequireRLS {
			return err
		}
		slog.Error("Memory row security is not enforced. Use a separate restricted DATABASE_URL and set MEMRO_REQUIRE_RLS=true", "err", err)
	}
	for _, fn := range o.onStart {
		if err := fn(ctx, pool); err != nil {
			return err
		}
	}

	st := store.New(pool)
	provider := embed.New(cfg.EmbeddingProvider, cfg.EmbeddingModel, cfg.OpenAIAPIKey, cfg.VoyageAPIKey, cfg.EmbeddingBaseURL, cfg.EmbeddingCacheMax)
	slog.Info("embedding provider", "name", provider.Name(), "model", provider.Model(), "enabled", provider.Enabled())
	ix := indexer.New(st, provider)
	eng := engine.New(pool, provider, ix)
	eng.SetOwnerSearchLimit(cfg.SearchOwnerLimit)
	eng.SetEmbeddingQueryTimeout(cfg.EmbeddingQueryTimeout)
	// Off unless DB_WRITE_RESERVE is set: on a laptop the 210-agent benchmark
	// was too noisy to show a gain, so it is measured on CI first (#520).
	if reserve := cfg.DBWriteReserve; reserve > 0 {
		slots := max(1, int(cfg.DBMaxConns)-reserve)
		eng.SetSearchLimit(slots, cfg.SearchQueueWait)
		slog.Info("search limit", "slots", slots, "write_reserve", reserve)
	}
	eng.SetHNSWMinDocuments(cfg.SearchHNSWMinDocuments)
	eng.SetHNSWHalfvec(cfg.SearchHNSWHalfvec)
	if cfg.SearchRerankEnabled && cfg.SearchRerankURL != "" {
		eng.SetReranker(engine.NewHTTPReranker(cfg.SearchRerankURL))
	} else if cfg.SearchRerankEnabled {
		slog.Warn("SEARCH_RERANK_ENABLED is on but SEARCH_RERANK_URL is empty; reranking disabled")
	}
	ix.OnIndexed = eng.Cache().InvalidateAgent
	files, err := filestore.NewLocal(cfg.FileStoragePath)
	if err != nil {
		return err
	}

	usage, quota := o.usage, o.quota
	if usage == nil {
		usage = api.StoreUsageMeter(st)
	}
	if quota == nil {
		quota = extension.PerAgentCap{Max: cfg.MemorySoftCap}
	}
	conns, err := connectors.New(connectors.Deps{Config: cfg, Pool: pool, Store: st, Indexer: ix,
		Invalidate: eng.Cache().InvalidateAgent, Quota: quota, Usage: usage})
	if err != nil {
		return err
	}

	go ix.Run(ctx)
	if cfg.MemoryUpdateDetection {
		go eng.RunUpkeep(ctx)
	}
	go indexer.RunGraphMaintenance(ctx, st)
	go store.RunCoordinationPurge(ctx, st)
	go conns.Run(ctx)

	srv := api.NewServer(api.Deps{
		Config: cfg, Store: st, Engine: eng, Embed: provider, Indexer: ix, Files: files,
		Stuck: api.StuckConfig{Interval: 15 * time.Second},
		Email: email.New(cfg.EmailHost, cfg.EmailPort, cfg.EmailUser, cfg.EmailPass, cfg.EmailFrom),
		Usage: usage, Quota: quota, Routes: o.routes, Connectors: conns, SignInCodes: o.codes, TaskBundles: o.taskBundles, AccountGuard: o.accountGuard,
	})
	srv.ListenForChanges()
	go srv.RunHourlyJobs(ctx)
	go srv.RunStuckMonitor(ctx)
	go srv.RunOrphanedTasks(ctx)
	go srv.RunRequestLog(ctx)
	httpServer := &http.Server{
		Addr:              ":" + strconv.Itoa(cfg.Port),
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      120 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	errCh := make(chan error, 1)
	go func() {
		slog.Info("listening", "addr", httpServer.Addr)
		errCh <- httpServer.ListenAndServe()
	}()

	select {
	case err := <-errCh:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case <-ctx.Done():
		slog.Info("shutting down")
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	return httpServer.Shutdown(shutdownCtx)
}

// migrate runs the core migrations, as the schema owner when
// MIGRATE_DATABASE_URL is set and otherwise on the server's own pool.
func migrate(ctx context.Context, cfg config.Config, pool *pgxpool.Pool) error {
	if cfg.MigrateDatabaseURL == "" {
		return db.Migrate(ctx, pool, migrations.FS)
	}
	owner, err := db.Open(ctx, cfg.MigrateDatabaseURL, 2, 0)
	if err != nil {
		return fmt.Errorf("migration database: %w", err)
	}
	defer owner.Close()
	return db.Migrate(ctx, owner, migrations.FS)
}
