// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package metrics defines the Prometheus metrics exposed on /metrics. Names
// match the Rust backend so existing dashboards keep working.
package metrics

import (
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

var (
	MemoriesCreated         = counter("memro_memories_created_total", "Total memories created")
	MemoriesDeleted         = counter("memro_memories_deleted_total", "Total memories deleted")
	SearchesTotal           = counter("memro_searches_total", "Total searches executed")
	IdentitiesCreated       = counter("memro_identities_created_total", "Total agent identities created")
	TenantsCreated          = counter("memro_tenants_created_total", "Total tenants created")
	SearchCacheHits         = counter("memro_search_cache_hits_total", "Search result cache hits")
	SearchCacheMisses       = counter("memro_search_cache_misses_total", "Search result cache misses")
	SearchQueued            = counter("memro_search_queued_total", "Searches that waited for a free slot (#520)")
	SearchBusy              = counter("memro_search_busy_total", "Searches refused after waiting their whole turn (#520)")
	GraphViewCacheHits      = counter("memro_graph_view_cache_hits_total", "Dashboard memory graph cache hits")
	GraphViewCacheMisses    = counter("memro_graph_view_cache_misses_total", "Dashboard memory graph cache misses")
	RateLimitHits           = counter("memro_rate_limit_hits_total", "Requests rejected by the rate limiter")
	LegacySignatureRequests = counter("memro_legacy_signature_requests_total", "Requests accepted with legacy v1 signatures")
	HTTPErrors              = promauto.NewCounterVec(prometheus.CounterOpts{Name: "memro_http_errors_total", Help: "HTTP error responses"}, []string{"status"})
	EmbeddingQueue          = promauto.NewGauge(prometheus.GaugeOpts{Name: "memro_embedding_queue_depth", Help: "Memories waiting to be embedded"})
	EmbeddingFailures       = counter("memro_embedding_failures_total", "Embedding batches that failed")
	ConnectorJobs           = promauto.NewCounterVec(prometheus.CounterOpts{Name: "memro_connector_jobs_total", Help: "Connector jobs run, by kind and result"}, []string{"kind", "result"})
	ConnectorWebhooks       = promauto.NewCounterVec(prometheus.CounterOpts{Name: "memro_connector_webhooks_total", Help: "Connector webhooks received, by provider and result"}, []string{"provider", "result"})
	ConnectorMemories       = promauto.NewCounterVec(prometheus.CounterOpts{Name: "memro_connector_memories_total", Help: "Memories created or deleted by connectors"}, []string{"provider", "action"})
	ConnectorQueue          = promauto.NewGauge(prometheus.GaugeOpts{Name: "memro_connector_jobs_due", Help: "Connector jobs due to run"})
	HTTPRequestSeconds      = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name: "memro_http_request_duration_seconds", Help: "HTTP request latency", Buckets: prometheus.DefBuckets,
	}, []string{"route", "status"})
	CoordinationClaims       = promauto.NewCounterVec(prometheus.CounterOpts{Name: "memro_coordination_claims_total", Help: "Total coordination claims by outcome"}, []string{"outcome"})
	CoordinationHookEvents   = promauto.NewCounterVec(prometheus.CounterOpts{Name: "memro_coordination_hook_events_total", Help: "Coordination hook events received by outcome"}, []string{"outcome"})
	CoordinationMachineSyncs = counter("memro_coordination_machine_syncs_total", "Machine presence syncs accepted")
	CoordinationExpirations  = counter("memro_coordination_expirations_total", "Total expired coordination leases reaped")
	CoordinationHandoffs     = counter("memro_coordination_handoffs_total", "Total coordination task handoffs")
	CoordinationChecks       = promauto.NewCounterVec(prometheus.CounterOpts{Name: "memro_coordination_checks_total", Help: "Pre-action checks by decision; blocks are split by whether the holder is still heartbeating"}, []string{"decision"})
	CoordinationTasksLost    = counter("memro_coordination_tasks_lost_total", "Task attempts whose worker stopped heartbeating before finishing")
	CoordinationTaskRecovery = promauto.NewHistogram(prometheus.HistogramOpts{
		Name: "memro_coordination_task_recovery_seconds", Help: "Time from a lost task attempt to its recovery by a person",
		Buckets: prometheus.ExponentialBuckets(30, 2, 12),
	})
	CoordinationWarningDelivery = promauto.NewHistogram(prometheus.HistogramOpts{
		Name: "memro_coordination_warning_delivery_seconds", Help: "Seconds from conflict notice creation to the first hook receipt at the server",
		Buckets: []float64{0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 900, 1800, 3600, 7200},
	})
	GraphEdgesCreated     = promauto.NewCounterVec(prometheus.CounterOpts{Name: "memro_graph_edges_created_total", Help: "Total graph edges created by relation type"}, []string{"type"})
	GraphExpansionErrors  = counter("memro_graph_expansion_errors_total", "Total graph expansion queries that failed or timed out")
	GraphExpansionApplied = promauto.NewCounterVec(prometheus.CounterOpts{Name: "memro_graph_expansion_applied_total", Help: "Search graph expansions applied by mode"}, []string{"mode"})
)

func counter(name, help string) prometheus.Counter {
	return promauto.NewCounter(prometheus.CounterOpts{Name: name, Help: help})
}
