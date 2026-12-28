// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"context"
	"math"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/internal/domain"
	"github.com/memrohq/memro/server/internal/metrics"
)

const (
	GraphMaxDepth = 2
	GraphMaxSeeds = 10
	GraphMaxEdges = 2000
	GraphMaxPaths = 200
)

type graphEdge struct {
	From       uuid.UUID
	To         uuid.UUID
	Type       domain.RelationType
	Confidence float32
}

type graphWalk struct {
	SeedID     uuid.UUID
	TargetID   uuid.UUID
	Path       []uuid.UUID
	Types      []domain.RelationType
	Confidence float32
	Hops       int
}

// DetectQueryIntent classifies query into "evolution", "historical", "current", "aggregation", or "multi_hop".

// graphBudget is how long graph expansion may add to a search; past it, search
// returns the plain hybrid results.
var graphBudget = 150 * time.Millisecond

func DetectQueryIntent(query string) string {
	q := strings.ToLower(strings.TrimSpace(query))

	// 1. Evolution / change queries (asks about transition, past vs present, or state changes)
	hasPast := strings.Contains(q, "previous") || strings.Contains(q, "initially") || strings.Contains(q, "formerly") || strings.Contains(q, "used to") || strings.Contains(q, "in the past") || strings.Contains(q, "prior to") || strings.Contains(q, "former")
	hasPresent := strings.Contains(q, "now") || strings.Contains(q, "current") || strings.Contains(q, "today") || strings.Contains(q, "recent")
	if hasPast && hasPresent {
		return "evolution"
	}
	if strings.Contains(q, "switch") || strings.Contains(q, "increase or decrease") || strings.Contains(q, "now vs") || strings.Contains(q, "change from") {
		return "evolution"
	}

	// 2. Historical queries (explicitly asking about former / previous state)
	if hasPast {
		return "historical"
	}

	// 3. Definite aggregation queries (totals, sums, listings across sessions)
	if strings.Contains(q, "total") || strings.Contains(q, "sum of") || strings.Contains(q, "list all") {
		return "aggregation"
	}

	// 4. Current truth queries ("so far", "as of", "currently", "current")
	if strings.Contains(q, "so far") || strings.Contains(q, "as of") || hasPresent {
		return "current"
	}

	// 5. Standard aggregation queries (how many, how much, how often, count)
	aggregationPatterns := []string{
		"how many", "how much", "how often", "count",
		"number of", "amount of", "overall",
	}
	for _, p := range aggregationPatterns {
		if strings.Contains(q, p) {
			return "aggregation"
		}
	}

	return "multi_hop"
}

// IsCountingQuery reports whether a query counts or totals things, whatever
// else it asks ("how many tanks do I currently have" is current and counting).
func IsCountingQuery(query string) bool {
	q := strings.ToLower(query)
	for _, p := range []string{"how many", "how much", "how often", "count", "number of", "amount of", "total", "sum of", "list all"} {
		if strings.Contains(q, p) {
			return true
		}
	}
	return false
}

func (e *Engine) rerankHybridResults(hybridResults []domain.SearchResult, edges []graphEdge) []domain.SearchResult {
	if len(hybridResults) <= 1 || len(edges) == 0 {
		return hybridResults
	}

	existingIDs := make(map[uuid.UUID]bool, len(hybridResults))
	for _, r := range hybridResults {
		if id, err := uuid.Parse(r.MemoryID); err == nil {
			existingIDs[id] = true
		}
	}

	degree := make(map[uuid.UUID]int, len(hybridResults))
	for _, edge := range edges {
		if existingIDs[edge.From] && existingIDs[edge.To] && edge.From != edge.To {
			degree[edge.From]++
			degree[edge.To]++
		}
	}

	reranked := make([]domain.SearchResult, len(hybridResults))
	copy(reranked, hybridResults)

	for i := range reranked {
		if id, err := uuid.Parse(reranked[i].MemoryID); err == nil {
			deg := degree[id]
			if deg > 0 {
				boost := 1.0 + 0.15*min(1.0, float32(deg)/3.0)
				reranked[i].Score *= boost
			}
		}
	}

	sort.SliceStable(reranked, func(i, j int) bool {
		return reranked[i].Score > reranked[j].Score
	})

	return reranked
}

// ExpandGraph executes bounded graph expansion from hybrid search seeds.
// It is strictly budgeted, tenant- and agent-scoped, and protects Recall@5 by never
// displacing the top 5 hybrid results.
func (e *Engine) ExpandGraph(ctx context.Context, q domain.SearchQuery, tenantID uuid.UUID, hybridResults []domain.SearchResult) ([]domain.SearchResult, *domain.GraphDiagnostics) {
	var teamID *uuid.UUID
	if q.Team != nil {
		teamID = &q.Team.ID
	}
	ctx = db.WithRLSScope(ctx, tenantID, q.AgentID, teamID)
	defer since(ctx, "graph", time.Now())
	if !q.GraphRetrievalEnabled {
		return hybridResults, &domain.GraphDiagnostics{Applied: false, Reason: "disabled"}
	}
	if q.GraphMode == "" {
		return hybridResults, &domain.GraphDiagnostics{Applied: false, Reason: "not_requested"}
	}
	if len(hybridResults) == 0 {
		return hybridResults, &domain.GraphDiagnostics{Applied: false, Reason: "no_seeds"}
	}

	intent := DetectQueryIntent(q.Query)
	start := time.Now()
	timeoutCtx, cancel := context.WithTimeout(ctx, graphBudget)
	defer cancel()

	numSeeds := min(len(hybridResults), min(q.Limit, GraphMaxSeeds))
	seeds := hybridResults[:numSeeds]

	seedScores := map[uuid.UUID]float32{}
	seedIDs := make([]uuid.UUID, 0, numSeeds)
	existingIDs := map[uuid.UUID]bool{}
	for _, r := range hybridResults {
		if id, err := uuid.Parse(r.MemoryID); err == nil {
			existingIDs[id] = true
		}
	}
	for _, s := range seeds {
		if id, err := uuid.Parse(s.MemoryID); err == nil {
			seedIDs = append(seedIDs, id)
			seedScores[id] = s.Score
		}
	}

	edges, truncatedEdges, err := e.fetchScopedEdges(timeoutCtx, seedIDs, tenantID, q)
	if err != nil {
		metrics.GraphExpansionErrors.Inc()
		return hybridResults, &domain.GraphDiagnostics{
			Applied:     false,
			Mode:        q.GraphMode,
			Seeds:       numSeeds,
			ElapsedMS:   time.Since(start).Milliseconds(),
			Reason:      "edge_fetch_error",
			QueryIntent: intent,
		}
	}

	// 1. Rerank mode: degree/connectivity reranking with ZERO new nodes injected
	if q.GraphMode == "rerank" {
		reranked := e.rerankHybridResults(hybridResults, edges)
		metrics.GraphExpansionApplied.WithLabelValues("rerank").Inc()
		return reranked, &domain.GraphDiagnostics{
			Applied:       true,
			Mode:          "rerank",
			Seeds:         numSeeds,
			EdgesExamined: len(edges),
			Paths:         0,
			NodesAdded:    0,
			Truncated:     truncatedEdges,
			ElapsedMS:     time.Since(start).Milliseconds(),
			QueryIntent:   intent,
		}
	}

	// 2. Selective mode with aggregation query: bypass node injection to prevent context dilution
	if q.GraphMode == "selective" && intent == "aggregation" {
		reranked := e.rerankHybridResults(hybridResults, edges)
		metrics.GraphExpansionApplied.WithLabelValues("selective").Inc()
		return reranked, &domain.GraphDiagnostics{
			Applied:       true,
			Mode:          "selective",
			Seeds:         numSeeds,
			EdgesExamined: len(edges),
			Paths:         0,
			NodesAdded:    0,
			Truncated:     truncatedEdges,
			ElapsedMS:     time.Since(start).Milliseconds(),
			Reason:        "aggregation_query_rerank_only",
			QueryIntent:   intent,
		}
	}

	walks, truncatedPaths := e.traverseGraph(seedIDs, edges, q.GraphMode)

	// Group walks by target node and pick the best scoring path
	type candidateScore struct {
		targetID   uuid.UUID
		seedID     uuid.UUID
		path       []uuid.UUID
		types      []string
		hops       int
		finalScore float32
	}

	bestCandidates := map[uuid.UUID]candidateScore{}
	for _, w := range walks {
		if existingIDs[w.TargetID] {
			continue // Already in hybrid results
		}
		seedScore := seedScores[w.SeedID]
		typeWeight := relationWeight(w.Types)
		// Score = seed_score * path_confidence * 0.7^(hops-1) * type_weight
		decay := float32(math.Pow(0.7, float64(max(0, w.Hops-1))))
		score := seedScore * w.Confidence * decay * typeWeight

		prev, exists := bestCandidates[w.TargetID]
		if !exists || score > prev.finalScore {
			typeStrs := make([]string, len(w.Types))
			for i, t := range w.Types {
				typeStrs[i] = string(t)
			}
			bestCandidates[w.TargetID] = candidateScore{
				targetID:   w.TargetID,
				seedID:     w.SeedID,
				path:       w.Path,
				types:      typeStrs,
				hops:       w.Hops,
				finalScore: score,
			}
		}
	}

	if len(bestCandidates) == 0 {
		return hybridResults, &domain.GraphDiagnostics{
			Applied:       true,
			Mode:          q.GraphMode,
			Seeds:         numSeeds,
			EdgesExamined: len(edges),
			Paths:         len(walks),
			NodesAdded:    0,
			Truncated:     truncatedEdges || truncatedPaths,
			ElapsedMS:     time.Since(start).Milliseconds(),
			Reason:        "no_new_nodes",
			QueryIntent:   intent,
		}
	}

	// Rank candidate nodes by score
	candList := make([]candidateScore, 0, len(bestCandidates))
	for _, c := range bestCandidates {
		candList = append(candList, c)
	}
	sort.Slice(candList, func(i, j int) bool {
		return candList[i].finalScore > candList[j].finalScore
	})

	// Graph neighbours must pass the same filters as search results.
	candIDs := make([]uuid.UUID, len(candList))
	for i, c := range candList {
		candIDs[i] = c.targetID
	}
	allowed, err := e.searchableIDs(timeoutCtx, q, tenantID, candIDs)
	if err != nil {
		metrics.GraphExpansionErrors.Inc()
		return hybridResults, &domain.GraphDiagnostics{
			Applied:     false,
			Mode:        q.GraphMode,
			Seeds:       numSeeds,
			ElapsedMS:   time.Since(start).Milliseconds(),
			Reason:      "filter_error",
			QueryIntent: intent,
		}
	}
	candList = slices.DeleteFunc(candList, func(c candidateScore) bool { return !allowed[c.targetID] })

	// Max graph additions: ceil(limit / 3)
	maxGraphSlots := int(math.Ceil(float64(q.Limit) / 3.0))
	if len(candList) > maxGraphSlots {
		candList = candList[:maxGraphSlots]
	}

	candIDs = make([]uuid.UUID, len(candList))
	candScoreMap := make(map[uuid.UUID]float32, len(candList))
	for i, c := range candList {
		candIDs[i] = c.targetID
		candScoreMap[c.targetID] = c.finalScore
	}

	loadedGraphResults, err := e.loadResults(timeoutCtx, candIDs, candScoreMap, nil)
	if err != nil {
		metrics.GraphExpansionErrors.Inc()
		return hybridResults, &domain.GraphDiagnostics{
			Applied:     false,
			Mode:        q.GraphMode,
			Seeds:       numSeeds,
			ElapsedMS:   time.Since(start).Milliseconds(),
			Reason:      "load_results_error",
			QueryIntent: intent,
		}
	}

	// Attach Graph provenance metadata
	loadedMap := map[uuid.UUID]domain.SearchResult{}
	for _, res := range loadedGraphResults {
		if id, err := uuid.Parse(res.MemoryID); err == nil {
			c := bestCandidates[id]
			pathStrs := make([]string, len(c.path))
			for pIdx, pNode := range c.path {
				pathStrs[pIdx] = pNode.String()
			}
			res.Graph = &domain.ResultGraphInfo{
				SeedID:        c.seedID.String(),
				Path:          pathStrs,
				RelationTypes: c.types,
				Hops:          c.hops,
			}
			loadedMap[id] = res
		}
	}

	// Slot replacement preserving the top 5 hybrid results (or all of them
	// when limit is below 5); the total never exceeds limit.
	keepHybridCount := min(max(min(5, q.Limit), q.Limit-len(candList)), len(hybridResults))

	finalResults := make([]domain.SearchResult, 0, q.Limit)
	finalResults = append(finalResults, hybridResults[:keepHybridCount]...)

	// Append graph results that were loaded
	for _, c := range candList {
		if len(finalResults) >= q.Limit {
			break
		}
		if res, ok := loadedMap[c.targetID]; ok {
			finalResults = append(finalResults, res)
		}
	}

	// If there is still capacity, fill with remaining hybrid results
	if len(finalResults) < q.Limit && len(hybridResults) > keepHybridCount {
		for _, h := range hybridResults[keepHybridCount:] {
			if len(finalResults) >= q.Limit {
				break
			}
			finalResults = append(finalResults, h)
		}
	}

	metrics.GraphExpansionApplied.WithLabelValues(q.GraphMode).Inc()

	diag := &domain.GraphDiagnostics{
		Applied:       true,
		Mode:          q.GraphMode,
		Seeds:         numSeeds,
		EdgesExamined: len(edges),
		Paths:         len(walks),
		NodesAdded:    len(candList),
		Truncated:     truncatedEdges || truncatedPaths,
		ElapsedMS:     time.Since(start).Milliseconds(),
		QueryIntent:   intent,
	}

	return finalResults, diag
}

func (e *Engine) fetchScopedEdges(ctx context.Context, seeds []uuid.UUID, tenantID uuid.UUID, q domain.SearchQuery) ([]graphEdge, bool, error) {
	if len(seeds) == 0 {
		return nil, false, nil
	}
	frontier := make([]uuid.UUID, len(seeds))
	copy(frontier, seeds)

	var allEdges []graphEdge
	seenEdge := map[[3]any]bool{}
	truncated := false

	// Fetch up to 2 hops
	for hop := 0; hop < GraphMaxDepth; hop++ {
		if len(frontier) == 0 || len(allEdges) >= GraphMaxEdges {
			break
		}
		args := []any{q.AgentID, tenantID, frontier, GraphMaxEdges - len(allEdges)}
		scope := ownerClause(q, &args) + searchableFilter + queryFilter(q, &args)
		rows, err := e.rlspool.Query(ctx, `
            SELECT source_memory_id, target_memory_id, relation_type, COALESCE(confidence, 1.0)::REAL
			FROM memory_relations
			WHERE (source_memory_id = ANY($3) OR target_memory_id = ANY($3))
              AND tenant_id=$2 AND created_by=$1
              AND EXISTS (SELECT 1 FROM memories m WHERE m.id=source_memory_id AND `+scope+`)
              AND EXISTS (SELECT 1 FROM memories m WHERE m.id=target_memory_id AND `+scope+`)
            LIMIT $4`, args...)
		if err != nil {
			return nil, false, err
		}

		var nextFrontier []uuid.UUID
		for rows.Next() {
			var r graphEdge
			var t string
			if err := rows.Scan(&r.From, &r.To, &t, &r.Confidence); err != nil {
				rows.Close()
				return nil, false, err
			}
			r.Type = domain.RelationType(t)

			key := [3]any{r.From, r.To, r.Type}
			if !seenEdge[key] {
				seenEdge[key] = true
				allEdges = append(allEdges, r)
				if !slices.Contains(nextFrontier, r.From) {
					nextFrontier = append(nextFrontier, r.From)
				}
				if !slices.Contains(nextFrontier, r.To) {
					nextFrontier = append(nextFrontier, r.To)
				}
			}
			if len(allEdges) >= GraphMaxEdges {
				truncated = true
				break
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, false, err
		}
		frontier = nextFrontier
	}

	return allEdges, truncated, nil
}

func (e *Engine) traverseGraph(seedIDs []uuid.UUID, edges []graphEdge, mode string) ([]graphWalk, bool) {
	type queueItem struct {
		seedID uuid.UUID
		curID  uuid.UUID
		path   []uuid.UUID
		types  []domain.RelationType
		conf   float32
		depth  int
	}

	var walks []graphWalk
	queue := make([]queueItem, 0, len(seedIDs))
	for _, s := range seedIDs {
		queue = append(queue, queueItem{
			seedID: s,
			curID:  s,
			path:   []uuid.UUID{s},
			conf:   1.0,
			depth:  0,
		})
	}

	truncated := false
	visitedLegacy := map[[2]any]bool{}

	for len(queue) > 0 {
		if len(walks) >= GraphMaxPaths {
			truncated = true
			break
		}
		cur := queue[0]
		queue = queue[1:]

		if mode == "legacy" {
			// Legacy: drops short dead ends; visited set per node and depth
			if cur.depth >= GraphMaxDepth {
				if len(cur.path) > 1 {
					walks = append(walks, graphWalk{
						SeedID:     cur.seedID,
						TargetID:   cur.curID,
						Path:       cur.path,
						Types:      cur.types,
						Confidence: cur.conf,
						Hops:       cur.depth,
					})
				}
				continue
			}
			vKey := [2]any{cur.curID, cur.depth}
			if visitedLegacy[vKey] {
				continue
			}
			visitedLegacy[vKey] = true

			for _, edge := range edges {
				nextID, valid := stepEdge(cur.curID, edge)
				if valid && !slices.Contains(cur.path, nextID) {
					p := append(slices.Clone(cur.path), nextID)
					t := append(slices.Clone(cur.types), edge.Type)
					queue = append(queue, queueItem{
						seedID: cur.seedID,
						curID:  nextID,
						path:   p,
						types:  t,
						conf:   cur.conf * edge.Confidence,
						depth:  cur.depth + 1,
					})
				}
			}
		} else {
			// Bounded (PR #43): preserves short terminal paths, converging branches, path-local cycle check
			var nextEdges []struct {
				to   uuid.UUID
				edge graphEdge
			}
			if cur.depth < GraphMaxDepth {
				for _, edge := range edges {
					nextID, valid := stepEdge(cur.curID, edge)
					if valid && !slices.Contains(cur.path, nextID) {
						nextEdges = append(nextEdges, struct {
							to   uuid.UUID
							edge graphEdge
						}{nextID, edge})
					}
				}
			}

			if cur.depth >= GraphMaxDepth || len(nextEdges) == 0 {
				if len(cur.path) > 1 {
					walks = append(walks, graphWalk{
						SeedID:     cur.seedID,
						TargetID:   cur.curID,
						Path:       cur.path,
						Types:      cur.types,
						Confidence: cur.conf,
						Hops:       cur.depth,
					})
				}
				continue
			}

			for _, n := range nextEdges {
				p := append(slices.Clone(cur.path), n.to)
				t := append(slices.Clone(cur.types), n.edge.Type)
				queue = append(queue, queueItem{
					seedID: cur.seedID,
					curID:  n.to,
					path:   p,
					types:  t,
					conf:   cur.conf * n.edge.Confidence,
					depth:  cur.depth + 1,
				})
			}
		}
	}

	return walks, truncated
}

func stepEdge(cur uuid.UUID, e graphEdge) (uuid.UUID, bool) {
	if e.Type == domain.RelAssociated {
		if e.From == cur {
			return e.To, true
		}
		if e.To == cur {
			return e.From, true
		}
		return uuid.Nil, false
	}
	// Directed edge: follow From -> To
	if e.From == cur {
		return e.To, true
	}
	return uuid.Nil, false
}

func relationWeight(types []domain.RelationType) float32 {
	weight := float32(1.0)
	for _, t := range types {
		switch t {
		case domain.RelUpdates, domain.RelCauses:
			weight *= 1.0
		case domain.RelDerives, domain.RelExtends:
			weight *= 0.8
		case domain.RelAssociated:
			weight *= 0.6
		default:
			weight *= 0.5
		}
	}
	return weight
}
