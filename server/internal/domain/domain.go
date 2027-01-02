// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package domain holds the core types shared across the backend. JSON field
// names match the wire format the SDKs and MCP server already use.
package domain

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

// DefaultTenantID is the tenant every identity belongs to until multi-tenant
// onboarding exists.
var DefaultTenantID = uuid.Nil

type MemoryType string

const (
	Episodic   MemoryType = "episodic"
	Semantic   MemoryType = "semantic"
	Procedural MemoryType = "procedural"
	Profile    MemoryType = "profile"
)

// ParseMemoryType accepts a type name in any case, with surrounding spaces.
func ParseMemoryType(s string) (MemoryType, bool) {
	switch t := MemoryType(strings.ToLower(strings.TrimSpace(s))); t {
	case Episodic, Semantic, Procedural, Profile:
		return t, true
	}
	return "", false
}

type Visibility string

const (
	Private Visibility = "private"
	Shared  Visibility = "shared"
	Public  Visibility = "public"
)

func ParseVisibility(s string) (Visibility, bool) {
	switch Visibility(s) {
	case Private, Shared, Public:
		return Visibility(s), true
	}
	return "", false
}

type Memory struct {
	Importance       int    `json:"importance,omitempty"`
	ImportanceReason string `json:"importance_reason,omitempty"`

	// Read-time attribution matches SearchResult. Personal memories omit email.
	Scope   string `json:"scope,omitempty"`
	Author  string `json:"author,omitempty"`
	SavedBy string `json:"saved_by,omitempty"`
	Validity
	ID                uuid.UUID       `json:"id"`
	AgentID           string          `json:"agent_id"`
	TenantID          uuid.UUID       `json:"tenant_id"`
	Content           string          `json:"content"`
	MemoryType        MemoryType      `json:"memory_type"`
	Visibility        Visibility      `json:"visibility"`
	CreatedAt         time.Time       `json:"created_at"`
	FileID            *uuid.UUID      `json:"file_id"`
	AssetURL          *string         `json:"asset_url"`
	DocumentDate      time.Time       `json:"document_date"`
	EventDate         *time.Time      `json:"event_date"`
	SessionID         *uuid.UUID      `json:"session_id"`
	IsAtomic          bool            `json:"is_atomic"`
	EntityTags        []string        `json:"entity_tags"`
	RelationshipTypes []string        `json:"relationship_types"`
	AccessCount       int32           `json:"access_count"`
	LastAccessedAt    time.Time       `json:"last_accessed_at"`
	Confidence        float32         `json:"confidence"`
	Metadata          json.RawMessage `json:"metadata"`
	// Where the memory came from ("mcp", "dashboard", "import:pdf",
	// "connector:slack", "evolve", "api"…) and who wrote it ("agent", "user",
	// "system"); empty for memories stored before ADR 0032.
	Source     string `json:"source,omitempty"`
	AuthorType string `json:"author_type,omitempty"`
	// The project the memory belongs to (ADR 0044); nil is global, found in
	// every project.
	ProjectID *string `json:"project_id,omitempty"`
	// TeamID is set when a team key saved it (ADR 0045); the team's sharing
	// policy decides which members' agents read it.
	TeamID *uuid.UUID `json:"team_id,omitempty"`
	// Topics a team can share by (ADR 0045 §3), set by the saving agent.
	Topics []string `json:"topics,omitempty"`
	// Deduplicated is set only on create responses when an exact normalized
	// match was reused instead of storing a new memory.
	Deduplicated bool `json:"deduplicated,omitempty"`
}

// SkillSource marks a memory that holds an agent skill (#371): its content is
// the skill's name and description, metadata.skill its SKILL.md.
const SkillSource = "memro-skill"

func (m *Memory) IsSkill() bool {
	// Use the same case-sensitive key as PostgreSQL's metadata->>'source'.
	if len(m.Metadata) == 0 {
		return false
	}
	var meta map[string]json.RawMessage
	var source string
	return json.Unmarshal(m.Metadata, &meta) == nil && json.Unmarshal(meta["source"], &source) == nil && source == SkillSource
}

type AgentIdentity struct {
	ID        string     `json:"id"`
	UserID    *uuid.UUID `json:"user_id"`
	TenantID  uuid.UUID  `json:"tenant_id"`
	CreatedAt time.Time  `json:"created_at"`
}

type User struct {
	ID           uuid.UUID
	Email        string
	TenantID     uuid.UUID
	OTPHash      *string
	OTPExpiresAt *time.Time
	OTPAttempts  int
	CreatedAt    time.Time
}

type Session struct {
	ID        uuid.UUID
	UserID    uuid.UUID
	TenantID  uuid.UUID
	ExpiresAt time.Time
}

type Tenant struct {
	ID        uuid.UUID `json:"id"`
	Name      string    `json:"name"`
	Domain    *string   `json:"domain"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// RelationType values allowed by the memory_relations CHECK constraint.
type RelationType string

const (
	RelUpdates    RelationType = "updates"
	RelExtends    RelationType = "extends"
	RelDerives    RelationType = "derives"
	RelAssociated RelationType = "associated"
	RelCauses     RelationType = "causes"
)

type Relation struct {
	From       uuid.UUID
	To         uuid.UUID
	Type       RelationType
	Confidence float32
}

// --- Search -----------------------------------------------------------------

// TeamScope is the caller's team and what it shares (ADR 0045): listed
// projects (or every project), listed topics, or all memory. Profile
// memories are never shared.
type TeamScope struct {
	ID          uuid.UUID
	Mode        string // projects | topics | all
	AllProjects bool
	Projects    []string
	Topics      []string
}

type SearchQuery struct {
	AgentID    string
	Query      string
	Limit      int
	MemoryType string
	// ProjectID, when set, limits results to that project's and global
	// memories (ADR 0044); empty searches every memory.
	ProjectID string
	// Team, when set, also finds memories the caller's team shares (ADR 0045).
	Team *TeamScope
	Mode string // semantic | keyword | hybrid
	// PerSession, when above 0, caps results per conversation (session or
	// file) while diversifying hybrid candidates. Zero disables the cap.
	PerSession int
	// MMRDiversity applies maximum marginal relevance over the hybrid candidate pool.
	MMRDiversity bool
	// MinSimilarity abstains from weak semantic matches when positive.
	MinSimilarity      float32
	QueryDecomposition bool
	// ContextMode adds bounded chronological session context around matched memories.
	ContextMode string
	// Order controls result sequencing: "score" (default), "chronological", or "chronological_desc".
	Order string
	// ResolveContradictions, when true, detects contradicting facts among top hits
	// and marks older superseded versions with IsSuperseded=true.
	ResolveContradictions bool
	// IncludeLedger, when true, generates a deterministic chronological timeline ledger.
	IncludeLedger bool
	// AnchorDate is the reference timestamp for relative day calculations in the ledger.
	AnchorDate *time.Time
	// TemporalWeight (0..1), when > 0, blends similarity score with recency decay.
	TemporalWeight float32
	// GraphMode controls optional graph expansion: "" (disabled), "legacy", or "bounded".
	GraphMode string
	// GraphRetrievalEnabled indicates whether the server feature flag allows graph expansion.
	GraphRetrievalEnabled bool
	// AdaptiveDiversity, when true, automatically caps candidates per session for aggregation queries.
	AdaptiveDiversity bool
	// AggregatePerSession is the per-session cap applied when AdaptiveDiversity is active (default 3).
	AggregatePerSession int

	// ValidAt limits retrieval to facts effective at this instant.
	ValidAt    *time.Time
	AllTimes   bool
	FactStatus string
}

type ResultGraphInfo struct {
	SeedID        string   `json:"seed_id"`
	Path          []string `json:"path"`
	RelationTypes []string `json:"relation_types"`
	Hops          int      `json:"hops"`
}

type SearchResult struct {
	Importance       int    `json:"importance,omitempty"`
	ImportanceReason string `json:"importance_reason,omitempty"`

	// ProjectScoped is hydrated independently of personal/team visibility.
	// Only explain requests include scope and literal term overlap on the wire.
	ProjectScoped bool     `json:"-"`
	ProjectScope  string   `json:"project_scope,omitempty"`
	Matched       []string `json:"matched,omitempty"`
	SavedBy       string   `json:"saved_by,omitempty"`
	Evidence      string   `json:"evidence,omitempty"`
	Validity
	InactiveReason string  `json:"inactive_reason,omitempty"`
	MemoryID       string  `json:"memory_id"`
	Content        string  `json:"content"`
	Score          float32 `json:"score"`
	// Similarity is the cosine similarity between the query and the memory's
	// embedding, when both exist. Score is rank-based (fused) and suits ordering;
	// Similarity is the one to threshold on ("only relevant results").
	Similarity   *float32 `json:"similarity,omitempty"`
	MemoryType   string   `json:"memory_type"`
	CreatedAt    string   `json:"created_at"`
	DocumentDate *string  `json:"document_date,omitempty"`
	EventDate    *string  `json:"event_date,omitempty"`
	SessionID    *string  `json:"session_id,omitempty"`
	AssetURL     *string  `json:"asset_url"`
	IsSuperseded bool     `json:"is_superseded,omitempty"`
	// Author is the email of the person whose agent saved a team memory.
	Author string `json:"author,omitempty"`
	// Scope says where the memory comes from: "personal" or "team" (#300).
	Scope        string           `json:"scope,omitempty"`
	SupersededBy *string          `json:"superseded_by,omitempty"`
	Graph        *ResultGraphInfo `json:"graph,omitempty"`
}

type GraphDiagnostics struct {
	Applied       bool   `json:"applied"`
	Mode          string `json:"mode,omitempty"`
	Seeds         int    `json:"seeds,omitempty"`
	EdgesExamined int    `json:"edges_examined,omitempty"`
	Paths         int    `json:"paths,omitempty"`
	NodesAdded    int    `json:"nodes_added,omitempty"`
	Truncated     bool   `json:"truncated,omitempty"`
	ElapsedMS     int64  `json:"elapsed_ms,omitempty"`
	Reason        string `json:"reason,omitempty"`
	QueryIntent   string `json:"query_intent,omitempty"`
}

type SearchResponse struct {
	Results   []SearchResult    `json:"results"`
	Contexts  []SearchContext   `json:"contexts,omitempty"`
	Mode      string            `json:"mode"`
	LatencyMS int64             `json:"latency_ms"`
	Total     int               `json:"total"`
	Ledger    *string           `json:"ledger,omitempty"`
	Graph     *GraphDiagnostics `json:"graph,omitempty"`
}

type SearchContext struct {
	SessionID string        `json:"session_id"`
	LatestAt  string        `json:"latest_at"`
	Items     []ContextItem `json:"items"`
}

type ContextItem struct {
	// Read-time attribution matches SearchResult. Personal memories omit email.
	Scope    string `json:"scope,omitempty"`
	Author   string `json:"author,omitempty"`
	SavedBy  string `json:"saved_by,omitempty"`
	Evidence string `json:"evidence,omitempty"`
	Validity
	InactiveReason string  `json:"inactive_reason,omitempty"`
	MemoryID       string  `json:"memory_id"`
	Content        string  `json:"content"`
	MemoryType     string  `json:"memory_type"`
	CreatedAt      string  `json:"created_at"`
	EventDate      *string `json:"event_date,omitempty"`
	DocumentDate   *string `json:"document_date,omitempty"`
	Matched        bool    `json:"matched"`
	IsSuperseded   bool    `json:"is_superseded,omitempty"`
	SupersededBy   *string `json:"superseded_by,omitempty"`
}

// --- Memory engine results ----------------------------------------------------

type ReasoningResult struct {
	Answer     string        `json:"answer"`
	Why        string        `json:"why"`
	BasedOn    []uuid.UUID   `json:"based_on"`
	Confidence float32       `json:"confidence"`
	Paths      [][]uuid.UUID `json:"paths"`
}

// ResolutionResult serializes like the original Rust enum:
// {"Resolved": "<id>"} or {"Ambiguous": ["<a>", "<b>", "<expires_at>"]}.
type ResolutionResult struct {
	Resolved  *uuid.UUID
	A, B      uuid.UUID
	ExpiresAt *string
}

func (r ResolutionResult) MarshalJSON() ([]byte, error) {
	if r.Resolved != nil {
		return json.Marshal(map[string]uuid.UUID{"Resolved": *r.Resolved})
	}
	return json.Marshal(map[string][]any{"Ambiguous": {r.A, r.B, r.ExpiresAt}})
}

func (r *ResolutionResult) UnmarshalJSON(b []byte) error {
	var v struct {
		Resolved  *uuid.UUID
		Ambiguous []json.RawMessage
	}
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	if v.Resolved != nil {
		r.Resolved = v.Resolved
		return nil
	}
	if len(v.Ambiguous) != 3 {
		return fmt.Errorf("invalid resolution result")
	}
	if err := json.Unmarshal(v.Ambiguous[0], &r.A); err != nil {
		return err
	}
	if err := json.Unmarshal(v.Ambiguous[1], &r.B); err != nil {
		return err
	}
	return json.Unmarshal(v.Ambiguous[2], &r.ExpiresAt)
}

type EvolutionResult struct {
	MemoriesEvolved    int             `json:"memories_evolved"`
	PatternsIdentified []string        `json:"patterns_identified"`
	Diff               json.RawMessage `json:"diff"`
}

type TimelineEvent struct {
	Timestamp string `json:"timestamp"`
	Action    string `json:"action"`
	Details   string `json:"details"`
}

type MemoryTimeline struct {
	MemoryID uuid.UUID       `json:"memory_id"`
	Events   []TimelineEvent `json:"events"`
}

// SharedSQL is the condition for memories the team's policy shares (ADR 0045),
// on the memories table aliased p ("m." or ""). Profile memories are never
// shared. Values are appended to args and referenced by position.
func (t *TeamScope) SharedSQL(p string, args *[]any) string {
	*args = append(*args, t.ID)
	cond := fmt.Sprintf("%steam_id = $%d AND %smemory_type <> 'profile'", p, len(*args), p)
	switch {
	case t.Mode == "all":
	case t.Mode == "topics":
		*args = append(*args, t.Topics)
		cond += fmt.Sprintf(" AND %stopics && $%d::text[]", p, len(*args))
	case t.AllProjects:
		cond += " AND " + p + "project_id IS NOT NULL"
	default: // projects: only the ones the owner listed
		*args = append(*args, t.Projects)
		cond += fmt.Sprintf(" AND %sproject_id = ANY($%d::text[])", p, len(*args))
	}
	return cond
}
