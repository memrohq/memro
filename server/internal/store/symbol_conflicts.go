// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"cmp"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

// SymbolConflict is directional: a definition on one live branch may break
// a use on another. The session IDs link to the board's existing machine cards.
type SymbolConflict struct {
	Severity      string `json:"severity"`
	Repo          string `json:"repo"`
	Symbol        string `json:"symbol"`
	DefinedIn     string `json:"defined_in,omitempty"`
	ChangedBy     string `json:"changed_by"`
	ChangedBranch string `json:"changed_branch"`
	UsedBy        string `json:"used_by"`
	UsedBranch    string `json:"used_branch"`
	// How the definition's contract changed (signature, removed, renamed, ...)
	// and the caller's file, for the notice both agents get (#290).
	Changes []string `json:"changes,omitempty"`
	UsedIn  string   `json:"used_in,omitempty"`
}

// Ignore malformed hints without discarding the rest of a status card.
func contractHint(raw json.RawMessage) string {
	if len(raw) != 34 || raw[0] != '"' || raw[33] != '"' {
		return ""
	}
	id := string(raw[1:33])
	if strings.Trim(id, "0123456789abcdef") != "" {
		return ""
	}
	return id
}

type changedSymbol struct {
	ContractID      json.RawMessage `json:"contract_id,omitempty"`
	Name            string          `json:"name"`
	File            string          `json:"file"`
	ContractChanged bool            `json:"contract_changed"`
	// Optional parser metadata. A rename affects callers of the old name.
	Changes      []string `json:"changes"`
	PreviousName string   `json:"previous_name"`
	PreviousFile string   `json:"previous_file"`
	Removed      bool     `json:"removed"`
	Renamed      bool     `json:"renamed"`
}

type usedSymbol struct {
	Name      string  `json:"name"`
	File      string  `json:"file"`
	DefinedIn *string `json:"defined_in"`
	NewUse    *bool   `json:"new_use"`
	UsedIn    string  `json:"used_in"`
}

// A snapshot is an optional deduplication hint. Malformed metadata must
// leave the rest of a valid symbol card available for conflict checks.
type symbolSnapshot string

func (s *symbolSnapshot) UnmarshalJSON(raw []byte) error {
	*s = ""
	var digest string
	if json.Unmarshal(raw, &digest) == nil && len(digest) == 32 {
		if _, err := hex.DecodeString(digest); err == nil {
			*s = symbolSnapshot(digest)
		}
	}
	return nil
}

type symbolCard struct {
	taskAgentStatus
	Snapshot    symbolSnapshot  `json:"symbol_snapshot"`
	RepoID      string          `json:"repo_id"`
	Definitions []changedSymbol `json:"changed_symbols"`
	Uses        []usedSymbol    `json:"used_symbols"`
}

// SymbolConflicts consumes the board's ActiveCoordination, FreshPresence
// and RecentAgentLeases results for one scope, in that order. Presence is
// scoped by its query and has no scope key of its own. Both queries filter
// expiry with the database clock. History alone can never supply a match.
func SymbolConflicts(scope string, active []Lease, presence []Presence, history []Lease) []SymbolConflict {
	cards := liveSymbolCards(scope, active, presence, history)
	type symbolKey struct{ repo, name string }
	type definition struct {
		session, file string
		changes       []string
	}
	index := make(map[symbolKey][]definition)
	type declarationKey struct{ session, file, name string }
	contracts := make(map[declarationKey]string)
	for session, card := range cards {
		for _, d := range card.Definitions {
			if !d.ContractChanged && !d.Removed && !d.Renamed && d.PreviousName == "" &&
				!slices.Contains(d.Changes, "removed") && !slices.Contains(d.Changes, "renamed") {
				continue
			}
			name := cmp.Or(d.PreviousName, d.Name)
			file, ok := symbolPath(cmp.Or(d.PreviousFile, d.File))
			if !ok || name == "" {
				continue
			}
			key := symbolKey{card.Repo, name}
			// A caller may already include this exact API on a different branch.
			// Ambiguous methods and legacy cards retain the warning.
			k := declarationKey{session, file, name}
			if _, duplicate := contracts[k]; !duplicate && file != "" && !isContractName(name) &&
				d.ContractChanged && d.PreviousName == "" && d.PreviousFile == "" && !d.Removed && !d.Renamed &&
				!slices.Contains(d.Changes, "removed") && !slices.Contains(d.Changes, "renamed") && !slices.Contains(d.Changes, "moved") {
				contracts[k] = contractHint(d.ContractID)
			} else {
				contracts[k] = ""
			}
			changes := d.Changes
			if len(changes) == 0 {
				changes = []string{"contract changed"}
			}
			index[key] = append(index[key], definition{session, file, changes})
		}
	}

	// Multiple references (including unresolved ones) to the same changed
	// definition produce one warning per pair, at the strongest observed rank.
	type match struct{ changed, used, name, file string }
	type matchDetail struct {
		changes []string
		usedIn  string
	}
	details := make(map[match]matchDetail)
	const (
		low = iota + 1
		medium
		high
	)
	severity := []string{low: "low", medium: "medium", high: "high"}
	ranks := make(map[match]int)
	for session, caller := range cards {
		for _, u := range caller.Uses {
			file, callerFile := u.File, u.UsedIn
			// ADR 0041 publishes file as the definition. Parser-shaped reports
			// can give defined_in separately, in which case file is the caller.
			if u.DefinedIn != nil {
				file, callerFile = *u.DefinedIn, cmp.Or(u.UsedIn, u.File)
			}
			file, ok := symbolPath(file)
			if !ok {
				continue
			}
			// The current scanner samples added/changed lines only. A sender
			// reporting existing uses must also identify the edited caller.
			existing := u.NewUse != nil && !*u.NewUse
			if existing && !caller.edited(callerFile) {
				continue
			}
			for _, d := range index[symbolKey{caller.Repo, u.Name}] {
				source := cards[d.session]
				// Symbol samples only describe committed work. Review checkouts
				// of the same HEAD already contain both sides of the change.
				if source.Branch == caller.Branch ||
					(source.Snapshot != "" && source.Snapshot == caller.Snapshot) ||
					(source.RepoID != "" && caller.RepoID != "" && source.RepoID != caller.RepoID) {
					continue
				}
				if id := contracts[declarationKey{d.session, d.file, u.Name}]; id != "" && id == contracts[declarationKey{session, d.file, u.Name}] {
					continue
				}
				rank := high
				switch {
				case isContractName(u.Name) && file == "":
					// Schema, route and env contracts (#291) are matched by their
					// namespaced name; a caller can't name the migration or table file.
				case file == "" || d.file == "":
					rank = low
				case file != d.file:
					continue
				case existing:
					rank = medium
				}
				key := match{d.session, session, u.Name, d.file}
				ranks[key] = max(ranks[key], rank)
				// Cards come from a map: keep the same caller file whatever the order.
				if prev, ok := details[key]; !ok || callerFile < prev.usedIn {
					details[key] = matchDetail{d.changes, callerFile}
				}
			}
		}
	}
	out := make([]SymbolConflict, 0, len(ranks))
	for k, rank := range ranks {
		source, caller := cards[k.changed], cards[k.used]
		out = append(out, SymbolConflict{
			Severity: severity[rank], Repo: source.Repo,
			Symbol: k.name, DefinedIn: k.file, ChangedBy: k.changed, ChangedBranch: source.Branch,
			UsedBy: k.used, UsedBranch: caller.Branch,
			Changes: details[k].changes, UsedIn: details[k].usedIn,
		})
	}
	slices.SortFunc(out, func(a, b SymbolConflict) int {
		if a.Severity != b.Severity {
			return cmp.Compare(slices.Index(severity, b.Severity), slices.Index(severity, a.Severity))
		}
		return cmp.Or(cmp.Compare(a.ChangedBy, b.ChangedBy), cmp.Compare(a.UsedBy, b.UsedBy),
			cmp.Compare(a.Symbol, b.Symbol), cmp.Compare(a.DefinedIn, b.DefinedIn))
	})
	return out
}

// Symbol paths are already repo-relative. Preserve a real first directory
// named after the repo. Invalid paths must not turn into name-only guesses.
func symbolPath(raw string) (string, bool) {
	if raw == "" {
		return "", true
	}
	value := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if strings.HasPrefix(value, "/") || strings.ContainsAny(value, ":\x00\r\n") {
		return "", false
	}
	file := normalizeTaskPath("", value)
	return file, file != ""
}

func (c *symbolCard) edited(raw string) bool {
	file, ok := symbolPath(raw)
	if !ok || file == "" {
		return false
	}
	for _, f := range c.Changed {
		if p, valid := symbolPath(f.Path); valid && p == file {
			return true
		}
	}
	return false
}

func liveSymbolCards(scope string, active []Lease, presence []Presence, history []Lease) map[string]*symbolCard {
	cards := make(map[string]*symbolCard)
	if scope == "" {
		return cards
	}
	// Follow TaskOverlaps: a current agent lease supersedes retained state.
	// For local-only sessions, only the newest history entry can fence a
	// delayed sync. A new run started after that entry may reuse the session.
	add := func(id, repoID string, raw json.RawMessage) {
		var card symbolCard
		if id == "" || json.Unmarshal(raw, &card) != nil || terminalAgentState(card.State) ||
			strings.TrimSpace(card.Repo) == "" || strings.TrimSpace(card.Branch) == "" {
			return
		}
		card.RepoID = cmp.Or(repoID, card.RepoID)
		cards[id] = &card
	}
	latest := make(map[string]Presence)
	for _, p := range presence {
		if p.Resource != "agents/"+p.Session {
			continue
		}
		if old, ok := latest[p.Session]; !ok || p.UpdatedAt.After(old.UpdatedAt) {
			latest[p.Session] = p
		}
	}
	// RecentAgentLeases is newest first. Retain at most one entry for
	// each local session, even on boards with a week of historical cards.
	for _, l := range history {
		p, ok := latest[l.HolderSession]
		if !ok || l.ScopeKey != scope || l.Resource != p.Resource {
			continue
		}
		delete(latest, p.Session)
		// Synced history retains the sender's start time, but release uses
		// the database clock. The sender start is stable within a run but
		// can move backwards between runs after a clock adjustment.
		restarted := l.ReleasedAt != nil && p.Since.After(*l.ReleasedAt) && !p.Since.Equal(l.CreatedAt)
		if !terminalAgentState(statusOf(l.Status).State) || restarted {
			add(p.Session, p.RepoID, p.Status)
		}
	}
	for id, p := range latest {
		add(id, p.RepoID, p.Status)
	}
	for _, l := range active {
		if l.ScopeKey != scope || l.Resource != "agents/"+l.HolderSession || l.ReleasedAt != nil {
			continue
		}
		delete(cards, l.HolderSession)
		add(l.HolderSession, "", l.Status)
	}
	return cards
}

// Signature identifies one contract change meeting one use: a new change to
// the same symbol is a new signature, so it is announced again (#290).
func (c SymbolConflict) Signature() string {
	changes := slices.Clone(c.Changes)
	slices.Sort(changes)
	return "symbol:" + c.Repo + "/" + c.DefinedIn + "#" + c.Symbol + "@" + c.ChangedBranch + ">" + c.UsedBranch + "|" + strings.Join(changes, ",")
}

// Notice is the one message both agents get about a symbol conflict.
func (c SymbolConflict) Notice() string {
	where := c.DefinedIn
	if where == "" {
		where = "its definition"
	}
	used := c.UsedIn
	if used == "" {
		used = "its callers"
	}
	return fmt.Sprintf("Memro: %s (%s) changed %s in %s (%s); %s (%s) uses it in %s. "+
		"Coordinate before either lands: the user of %s should rebase after %s lands, or %s should keep the old signature.",
		c.ChangedBy, c.ChangedBranch, c.Symbol, where, strings.Join(c.Changes, ", "), c.UsedBy, c.UsedBranch, used,
		c.Symbol, c.ChangedBranch, c.ChangedBy)
}

// isContractName reports a schema, route or env contract (#291), published
// with a namespaced name instead of a code identifier.
func isContractName(name string) bool {
	for _, prefix := range []string{"column:", "table:", "route:", "env:"} {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}
