// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/domain"
)

func TestClassify(t *testing.T) {
	cases := map[string]domain.MemoryType{
		"I prefer dark mode":              domain.Profile,
		"Yesterday I went to the market":  domain.Episodic,
		"Paris is the capital of France":  domain.Semantic,
		"We worked on the launch all day": domain.Episodic,
		// The four kinds of memory worth keeping (ADR 0012 follow-up).
		"Memro uses PostgreSQL for persistent storage.":                               domain.Semantic,
		"User prefers reviewing migrations before deployment.":                        domain.Profile,
		"User prefers TypeScript":                                                     domain.Profile,
		"The user always wants concise answers.":                                      domain.Profile,
		"I'm a backend engineer on the billing team":                                  domain.Profile,
		"To run integration tests, start PostgreSQL before executing the test suite.": domain.Procedural,
		"How to deploy: push to main, then promote the tested SHA.":                   domain.Procedural,
		"Run `make release` to publish the CLI.":                                      domain.Procedural,
		"Step 1: dump the billing tables.":                                            domain.Procedural,
		"The P0 billing isolation tests passed on the feature branch.":                domain.Episodic,
		"PR #6 was merged and 0.1.5 published to npm.":                                domain.Episodic,
		// States, not events, stay semantic.
		"Memro is deployed on one GCP VM in asia-south1.":        domain.Semantic,
		"The API went through Cloudflare before reaching Caddy.": domain.Semantic,
		"Billing lives only in memro-cloud.":                     domain.Semantic,
	}
	for in, want := range cases {
		if got := Classify(in)[0].Type; got != want {
			t.Errorf("Classify(%q) = %s, want %s", in, got, want)
		}
	}
}

func TestDetectContradiction(t *testing.T) {
	if DetectContradiction("I love hiking", "I hate hiking") <= 0.5 {
		t.Error("sentiment flip not detected")
	}
	if DetectContradiction("The sky is blue", "Coffee is hot") > 0.5 {
		t.Error("false positive on unrelated statements")
	}
	if DetectContradiction("Billing contact is Marco", "Billing contact is Ana") <= 0.5 {
		t.Error("slot-based entity conflict not detected")
	}
	if DetectContradiction("User prefers TypeScript", "User prefers Python") <= 0.5 {
		t.Error("preference slot conflict not detected")
	}
	if DetectContradiction("Use TypeScript for backend", "Don't use TypeScript for backend") <= 0.5 {
		t.Error("direct negation conflict not detected")
	}
}

func TestResolve(t *testing.T) {
	now := time.Now()
	fresh := conflictSide{ID: uuid.New(), CreatedAt: now, Access: 10, Confidence: 1}
	stale := conflictSide{ID: uuid.New(), CreatedAt: now.Add(-60 * 24 * time.Hour), Access: 0, Confidence: 0.5}
	r := resolve(fresh, stale, now, DefaultWeights)
	if r.Resolved == nil || *r.Resolved != fresh.ID {
		t.Fatalf("expected fresh memory to win, got %+v", r)
	}
	same := conflictSide{ID: uuid.New(), CreatedAt: now, Access: 10, Confidence: 1}
	r = resolve(fresh, same, now, DefaultWeights)
	if r.Resolved != nil || r.ExpiresAt == nil {
		t.Fatalf("expected ambiguous result, got %+v", r)
	}
}

// The JSON shape must match the original Rust enum serialization.
func TestResolutionResultJSON(t *testing.T) {
	id := uuid.MustParse("11111111-1111-1111-1111-111111111111")
	b, _ := json.Marshal(domain.ResolutionResult{Resolved: &id})
	if string(b) != `{"Resolved":"11111111-1111-1111-1111-111111111111"}` {
		t.Fatalf("resolved json = %s", b)
	}
	exp := "2026-01-01T00:00:00Z"
	b, _ = json.Marshal(domain.ResolutionResult{A: id, B: id, ExpiresAt: &exp})
	if !strings.HasPrefix(string(b), `{"Ambiguous":["11111111`) {
		t.Fatalf("ambiguous json = %s", b)
	}
	var back domain.ResolutionResult
	if err := json.Unmarshal(b, &back); err != nil || back.ExpiresAt == nil || *back.ExpiresAt != exp {
		t.Fatalf("round trip failed: %v %+v", err, back)
	}
}

func TestBFSWalks(t *testing.T) {
	a, b, c := uuid.New(), uuid.New(), uuid.New()
	nodes := []chainNode{{a, "A"}, {b, "B"}, {c, "C"}}
	edges := []domain.Relation{{From: a, To: b, Confidence: 0.9}, {From: b, To: c, Confidence: 0.5}}
	walks := bfsWalks(a, nodes, edges, 2)
	if len(walks) != 1 || len(walks[0].Path) != 3 {
		t.Fatalf("walks = %+v", walks)
	}
	if got := walks[0].Confidence; got < 0.449 || got > 0.451 {
		t.Fatalf("confidence = %v, want 0.45", got)
	}
}

func TestBFSWalksIncludesShortDeadEndPaths(t *testing.T) {
	a, b := uuid.New(), uuid.New()
	nodes := []chainNode{{ID: a, Content: "A"}, {ID: b, Content: "B"}}
	edges := []domain.Relation{{From: a, To: b, Confidence: 0.8}}
	walks := bfsWalks(a, nodes, edges, 2)
	if len(walks) != 1 {
		t.Fatalf("walks = %+v, want one short path ending at B", walks)
	}
	if len(walks[0].Path) != 2 || walks[0].Path[1] != b {
		t.Fatalf("path = %v, want A -> B", walks[0].Path)
	}
	if walks[0].Confidence < 0.799 || walks[0].Confidence > 0.801 {
		t.Fatalf("confidence = %v, want 0.8", walks[0].Confidence)
	}
}

func TestBFSWalksPreservesConvergingPaths(t *testing.T) {
	a, b, c, d := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	nodes := []chainNode{
		{ID: a, Content: "start"},
		{ID: b, Content: "left"},
		{ID: c, Content: "right"},
		{ID: d, Content: "shared conclusion"},
	}
	edges := []domain.Relation{
		{From: a, To: b, Confidence: 0.9},
		{From: a, To: c, Confidence: 0.8},
		{From: b, To: d, Confidence: 0.7},
		{From: c, To: d, Confidence: 0.6},
	}

	walks := bfsWalks(a, nodes, edges, 3)
	if len(walks) != 2 {
		t.Fatalf("walks = %+v, want both paths through the shared node", walks)
	}

	got := map[string]bool{}
	for _, walk := range walks {
		if len(walk.Path) != 3 || walk.Path[0] != a || walk.Path[2] != d {
			t.Fatalf("unexpected path: %v", walk.Path)
		}
		got[walk.Path[1].String()] = true
	}
	if !got[b.String()] || !got[c.String()] {
		t.Fatalf("lost one converging path: got %v, want middle nodes %s and %s", got, b, c)
	}
}

func TestResultCacheInvalidation(t *testing.T) {
	c := NewResultCache()
	q := domain.SearchQuery{AgentID: "agent", Query: "x", Limit: 5}
	c.Set(q, uuid.Nil, &domain.SearchResponse{Total: 1}, uuid.Nil)
	if _, ok := c.Get(q, uuid.Nil, uuid.Nil); !ok {
		t.Fatal("expected hit")
	}
	c.InvalidateAgent("agent")
	if _, ok := c.Get(q, uuid.Nil, uuid.Nil); ok {
		t.Fatal("expected miss after invalidation")
	}
}

// Regression (LongMemEval run, 2026-10-21): with keyword hits weighted 0.8
// and each list cut to the limit before fusing, keyword's best match scored
// below semantic's 10th and hybrid search never returned keyword-only hits.
func TestFuseRRFKeepsTheBestOfEachList(t *testing.T) {
	ids := func(n int) []uuid.UUID {
		out := make([]uuid.UUID, n)
		for i := range out {
			out[i] = uuid.New()
		}
		return out
	}
	semantic, keyword := ids(50), ids(50)

	top, scores := fuseRRF(semantic, keyword, 10)
	if len(top) != 10 {
		t.Fatalf("len = %d, want 10", len(top))
	}
	in := func(id uuid.UUID) bool { return slices.Contains(top, id) }
	if !in(semantic[0]) || !in(keyword[0]) {
		t.Fatal("the best match of each list must be returned")
	}
	if in(semantic[9]) && !in(keyword[1]) {
		t.Fatal("semantic's 10th outranks keyword's 2nd: lists are not weighted equally")
	}

	// Found by both: first, with the top score.
	both := keyword[7]
	semantic[3] = both
	top, scores = fuseRRF(semantic, keyword, 10)
	if top[0] != both || scores[both] <= scores[semantic[0]] {
		t.Fatalf("an item in both lists should rank first, got %v (score %.3f)", top[0], scores[both])
	}
	if s, _ := fuseRRF([]uuid.UUID{both}, []uuid.UUID{both}, 1); scores == nil || len(s) != 1 {
		t.Fatal("single item")
	}
	if _, sc := fuseRRF([]uuid.UUID{both}, []uuid.UUID{both}, 1); sc[both] != 1 {
		t.Fatalf("first in both lists scores %v, want 1", sc[both])
	}

	// One side empty (keyword-only or semantic-only mode): order is kept.
	top, _ = fuseRRF(nil, keyword, 5)
	if !slices.Equal(top, keyword[:5]) {
		t.Fatal("a single list keeps its order")
	}
}

func TestPickDiverseSpreadsAcrossConversations(t *testing.T) {
	a1, a2, a3, b1, c1, solo1, solo2 := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
	order := []uuid.UUID{a1, a2, a3, b1, solo1, solo2, c1}
	group := map[uuid.UUID]string{a1: "A", a2: "A", a3: "A", b1: "B", c1: "C"} // solo: no session
	got := pickDiverse(order, group, 5, 1)
	want := []uuid.UUID{a1, b1, solo1, solo2, c1}
	if !slices.Equal(got, want) {
		t.Fatalf("one per conversation first, ungrouped memories stand alone: %v", got)
	}
	got = pickDiverse(order, group, 7, 1)
	if !slices.Equal(got, []uuid.UUID{a1, b1, solo1, solo2, c1}) {
		t.Fatalf("hard cap keeps at most one result from each session: %v", got)
	}
	if got := pickDiverse(order, group, 4, 2); !slices.Equal(got, []uuid.UUID{a1, b1, solo1, solo2}) {
		t.Fatalf("unique sessions fill the first pass before using the cap of two: %v", got)
	}
}

// Updates found by the evolution benchmark's scenarios, and the traps that
// must stay independent (a false update hides a true fact).
func TestDetectContradictionChangesAndTraps(t *testing.T) {
	conflicts := [][2]string{
		{"The renewal owner is Marco.", "Renewal owner: Ana, since September."},
		{"Deploys happen on Fridays.", "Deploys moved to Tuesdays."},
		{"The team offsite is in Lisbon.", "The team offsite moved to Porto."},
		{"Memro stores its data in MongoDB.", "Memro moved its data from MongoDB to Postgres."},
		{"Staging database cluster endpoint is postgres-legacy.internal:5432", "Staging database cluster migrated to postgres-aurora-v2.internal:5432"},
	}
	for _, c := range conflicts {
		if got := DetectContradiction(c[0], c[1]); got < 0.7 {
			t.Errorf("DetectContradiction(%q, %q) = %.2f, want >= 0.7", c[0], c[1], got)
		}
	}
	independent := [][2]string{
		{"Deploys run on Kubernetes.", "Deploys moved to Tuesdays."},
		{"Ana is in the design team.", "Ana moved to the Berlin office."},
		{"Paid invoice 1042 to Acme on Monday.", "Paid invoice 1043 to Acme on Monday."},
		{"Memro supports Cursor.", "Memro supports Codex."},
		{"The staging database is Postgres 16.", "The staging database runs in asia-south1."},
		{"Ana handles billing questions.", "Ana prefers tea over coffee."},
		{"The office moved to Berlin.", "The office is Ana's favourite place."},
		{"The API endpoint is api.memro.co.", "The docs site moved to docs.memro.co."},
		{"The staging cluster endpoint is db.internal:5432.", "The staging cluster migrated to Kubernetes."},
	}
	for _, c := range independent {
		if got := DetectContradiction(c[0], c[1]); got >= 0.7 {
			t.Errorf("DetectContradiction(%q, %q) = %.2f, want < 0.7 (independent facts)", c[0], c[1], got)
		}
	}
}

func TestChangeReplacesWithUnicodeSubject(t *testing.T) {
	// Lowercasing U+023A expands from two UTF-8 bytes to three. Match offsets
	// computed from cleaned text must never be used to slice the original bytes.
	subject := strings.Repeat("Ⱥ", 20)
	if !changeReplaces(subject+" moved to Rome", subject+" is in Paris") {
		t.Fatal("Unicode subject location change was not recognized")
	}
}

func TestNearDuplicate(t *testing.T) {
	same := [][2]string{
		{"The API server is written in Go.", "The API server is written in Go."},
		{"Always review database migrations by hand before deploying.", "Review database migrations by hand before deploying, always."},
	}
	for _, c := range same {
		if !NearDuplicate(c[0], c[1]) {
			t.Errorf("NearDuplicate(%q, %q) = false, want true", c[0], c[1])
		}
	}
	different := [][2]string{
		{"Paid invoice 1042 to Acme on Monday.", "Paid invoice 1043 to Acme on Monday."},
		{"Memro supports Cursor, Codex and Windsurf.", "Memro supports Cursor, Codex and Copilot."},
		{"Use pnpm.", "Use npm."}, // too short to call
	}
	for _, c := range different {
		if NearDuplicate(c[0], c[1]) {
			t.Errorf("NearDuplicate(%q, %q) = true, want false", c[0], c[1])
		}
	}
}

// Counting questions keep near-identical memories: they're separate items.
func TestCountingQueriesKeepNearDuplicates(t *testing.T) {
	if !IsCountingQuery("How many tanks do I currently have?") || IsCountingQuery("What's my current tank setup?") {
		t.Fatal("IsCountingQuery misclassified")
	}
	day := func(d int) *string { s := time.Date(2026, 1, d, 0, 0, 0, 0, time.UTC).Format(time.RFC3339); return &s }
	mk := func() []domain.SearchResult {
		return []domain.SearchResult{
			{MemoryID: uuid.NewString(), Content: "I set up a new 20 gallon freshwater tank with tetras.", EventDate: day(1)},
			{MemoryID: uuid.NewString(), Content: "I set up a new 20 gallon freshwater tank with guppies.", EventDate: day(5)},
			{MemoryID: uuid.NewString(), Content: "Set up a new 20 gallon freshwater tank with tetras today.", EventDate: day(9)},
		}
	}
	counting := mk()
	resolveSearchContradictions(counting, nil, false, true)
	for _, r := range counting {
		if r.IsSuperseded {
			t.Errorf("counting query superseded %q", r.Content)
		}
	}
	plain := mk()
	resolveSearchContradictions(plain, nil)
	if !plain[0].IsSuperseded {
		t.Errorf("non-counting query should collapse the older restatement %q", plain[0].Content)
	}
}

// Chat messages sharing a word aren't contradictions just because one says
// "not" or "like" (LongMemEval: about 1 in 10 pairs of a session were).
func TestNegationNeedsTheSameClaim(t *testing.T) {
	independent := [][2]string{
		{"I like the idea of a seasonal theme, but I'm not sure how to incorporate it with my products.",
			"I'm thinking of expanding my product line to include some herbal teas and spice blends for my products."},
		{"I don't have time to cook during the week.", "I cook pasta on weekends with my partner."},
		{"I love the new office plants.", "The office printer is terrible this week."},
		{"Never use force push on main.", "We use npm to install packages."},
		{"Don't use npm in the docs repo either.", "Never use npm here."},
	}
	for _, c := range independent {
		if got := DetectContradiction(c[0], c[1]); got >= 0.7 {
			t.Errorf("DetectContradiction(%q, %q) = %.2f, want < 0.7", c[0], c[1], got)
		}
	}
	conflicts := [][2]string{
		{"Use TypeScript for backend", "Don't use TypeScript for backend"},
		{"I love hiking", "I hate hiking"},
		{"The team uses Slack for standups.", "The team does not use Slack for standups."},
		{"We use npm to install packages in this project.", "We switched this project to pnpm; never use npm."},
	}
	for _, c := range conflicts {
		if got := DetectContradiction(c[0], c[1]); got < 0.7 {
			t.Errorf("DetectContradiction(%q, %q) = %.2f, want >= 0.7", c[0], c[1], got)
		}
	}
}

// Sentiment and negation words count only as whole words: "badge" isn't "bad",
// "likely" isn't "like", and "dislike" isn't also "like".
func TestSentimentAndNegationAreWholeWords(t *testing.T) {
	notConflicts := [][2]string{
		{"Picked up my badge at the front desk.", "Good coffee at the front desk."},
		{"The bestseller list came out today.", "The worst traffic was on Monday."},
		{"Nothing changed in the release notes.", "The release notes changed."},
	}
	for _, p := range notConflicts {
		if c := DetectContradiction(p[0], p[1]); c != 0 {
			t.Errorf("%q vs %q: %v, want 0", p[0], p[1], c)
		}
	}
	conflicts := [][2]string{
		{"Users like the new dashboard.", "Users dislike the new dashboard."},
		{"I loved hiking in the hills.", "I hated hiking in the hills."},
		{"We use the staging cluster.", "We do not use the staging cluster."},
	}
	for _, p := range conflicts {
		if c := DetectContradiction(p[0], p[1]); c < 0.7 {
			t.Errorf("%q vs %q: %v, want >= 0.7", p[0], p[1], c)
		}
	}
}

func TestLessonMarkerIsNotASubject(t *testing.T) {
	if got := DetectContradiction("Lesson: Run migrations first.", "Lesson: Retry failed imports."); got != 0 {
		t.Fatalf("unrelated lessons conflict: %v", got)
	}
	if got := DetectContradiction("Lesson: Billing contact: Ana", "Billing contact: Marco"); got < 0.7 {
		t.Fatalf("missed a correction inside a lesson: %v", got)
	}
}

func TestFuseRRFEqualRanksPreserveFirstListPriority(t *testing.T) {
	a, b := uuid.New(), uuid.New()
	first, second := make([]uuid.UUID, 47), make([]uuid.UUID, 47)
	for i := range first {
		first[i], second[i] = uuid.New(), uuid.New()
	}
	first[31], first[38], first[46] = b, a, b
	second[31], second[38], second[46] = a, b, a
	for _, want := range []uuid.UUID{b, a} {
		top, scores := fuseRRF(first, second, 2)
		if scores[a] != scores[b] || len(top) != 2 || top[0] != want {
			t.Fatalf("equal rank contributions should prefer %v, got %v (scores %v, %v)", want, top, scores[a], scores[b])
		}
		first, second = second, first
	}
}

func TestBFSWalksStayWithinVisibleNodes(t *testing.T) {
	a, b, hidden := uuid.New(), uuid.New(), uuid.New()
	nodes := []chainNode{{a, "visible"}, {b, "also visible"}}
	edges := []domain.Relation{
		{From: a, To: hidden, Confidence: 1},
		{From: a, To: b, Confidence: 0.5},
		{From: b, To: hidden, Confidence: 1},
		{From: hidden, To: b, Confidence: 1},
	}
	walks := bfsWalks(a, nodes, edges, 2)
	if len(walks) != 1 || len(walks[0].Path) != 2 || walks[0].Path[1] != b || walks[0].Confidence != 0.5 {
		t.Fatalf("want just the visible short path, got %+v", walks)
	}
	if got := bfsWalks(hidden, nodes, edges, 2); len(got) != 0 {
		t.Fatalf("unexpected walk from a missing start: %+v", got)
	}
}
