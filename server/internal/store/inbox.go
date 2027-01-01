// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"sort"
	"strings"
	"time"
)

// InboxItem is one thing waiting on a person (#293), from an agent's status.
// It disappears everywhere once the agent's status changes, so answering on
// any device clears it on all of them.
type InboxItem struct {
	ID             string          `json:"id"`
	Kind           string          `json:"kind"` // approval, question, conflict, person_conflict, tests_failed
	Session        string          `json:"session"`
	OtherSession   string          `json:"other_session,omitempty"`
	OtherPerson    string          `json:"other_person,omitempty"`
	Resource       string          `json:"resource,omitempty"`
	Repo           string          `json:"repo,omitempty"`
	Machine        string          `json:"machine,omitempty"`
	Task           string          `json:"task,omitempty"`
	Detail         string          `json:"detail,omitempty"`
	SuggestedOrder string          `json:"suggested_order,omitempty"`
	Suggestions    []string        `json:"suggestions,omitempty"`
	Since          string          `json:"since,omitempty"`
	Approval       *InboxApproval  `json:"approval,omitempty"`
	Remote         json.RawMessage `json:"remote,omitempty"` // run fields for /coordination/commands (#268)
}

type InboxApproval struct {
	RequestID    string `json:"request_id"`
	ActionDigest string `json:"action_digest"`
	Tool         string `json:"tool"`
	Summary      string `json:"summary"`
}

// InboxItems lists what agents' status leases are waiting on, approvals first,
// then the oldest first.
func InboxItems(leases []Lease, personNotices ...PersonConflictNotice) []InboxItem {
	return InboxFromBoard("", leases, nil, personNotices...)
}

// InboxFromBoard chooses the current status before deriving items. Otherwise a
// working or terminal update can leave an older permission prompt actionable.
// The route to a machine is supplied by sync, never the status display name.
func InboxFromBoard(scope string, leases []Lease, presence []Presence, personNotices ...PersonConflictNotice) []InboxItem {
	type source struct {
		Lease
		machineID string
	}
	cards := make(map[string]source)
	for _, l := range leases {
		if old, ok := cards[l.Resource]; !ok || l.HeartbeatAt.After(old.HeartbeatAt) {
			cards[l.Resource] = source{Lease: l}
		}
	}
	for _, p := range presence {
		if p.Session == "" || p.Resource != "agents/"+p.Session || p.Machine == "" {
			continue
		}
		if old, ok := cards[p.Resource]; ok && !p.UpdatedAt.After(old.HeartbeatAt) {
			continue
		}
		cards[p.Resource] = source{Lease: Lease{ScopeKey: scope, RepoID: p.RepoID, Resource: p.Resource,
			HeartbeatAt: p.UpdatedAt, Status: p.Status}, machineID: p.Machine}
	}
	items := []InboxItem{}
	seenConflicts := make(map[string]bool)
	for _, card := range cards {
		l := card.Lease
		session, ok := strings.CutPrefix(l.Resource, "agents/")
		if !ok || len(l.Status) == 0 {
			continue
		}
		var st struct {
			State         string          `json:"state"`
			StateSince    string          `json:"state_since"`
			Repo          json.RawMessage `json:"repo"`
			Machine       string          `json:"machine"`
			Task          string          `json:"task"`
			Question      string          `json:"question"`
			WaitingReason string          `json:"waiting_reason"`
			RequestID     string          `json:"request_id"`
			ActionDigest  string          `json:"action_digest"`
			Approval      *struct {
				Tool    string `json:"tool"`
				Summary string `json:"summary"`
			} `json:"approval"`
			SessionID  string          `json:"session_id"`
			AttemptID  string          `json:"attempt_id"`
			RunID      string          `json:"run_id"`
			AgentID    string          `json:"agent_id"`
			Generation json.RawMessage `json:"generation"`
			Conflicts  []inboxConflict `json:"conflicts"`
			Results    struct {
				Tests struct {
					Command string `json:"command"`
					OK      *bool  `json:"ok"`
				} `json:"tests"`
			} `json:"results"`
		}
		if json.Unmarshal(l.Status, &st) != nil {
			continue
		}
		if st.State == "finished" || st.State == "stopped" || st.State == "crashed" {
			continue
		}
		base := InboxItem{Session: session, Machine: firstNonEmpty(st.Machine, card.machineID), Task: st.Task, Since: st.StateSince}
		// Optional fields from older clients may have a different shape.
		// Ignore those fields without losing a pending approval.
		_ = json.Unmarshal(st.Repo, &base.Repo)
		var remote json.RawMessage
		if st.RunID != "" {
			target := map[string]any{"run_id": st.RunID, "agent_id": st.AgentID, "session_id": session, "generation": st.Generation}
			if card.machineID == "" {
				remote, _ = json.Marshal(target) // legacy direct lease
			} else if st.SessionID == session && st.AgentID != "" {
				var generation string
				if json.Unmarshal(st.Generation, &generation) == nil && generation != "" {
					target["machine_id"] = card.machineID
					if st.AttemptID != "" {
						target["attempt_id"] = st.AttemptID
					}
					remote, _ = json.Marshal(target)
				}
			}
		}
		add := func(kind, detail string) {
			it := base
			it.Kind, it.Detail, it.ID = kind, detail, session+"|"+kind+"|"+st.StateSince
			if kind == "approval" {
				it.ID = session + "|approval|" + st.RequestID
				it.Approval = &InboxApproval{RequestID: st.RequestID, ActionDigest: st.ActionDigest, Tool: st.Approval.Tool, Summary: st.Approval.Summary}
				it.Remote = remote
			}
			items = append(items, it)
		}
		if st.State == "waiting_for_you" {
			switch {
			case st.RequestID != "" && st.ActionDigest != "" && st.Approval != nil:
				add("approval", st.Approval.Summary)
			case st.WaitingReason != "conflict":
				add("question", firstNonEmpty(st.Question, st.Task))
			}
		}
		for _, c := range st.Conflicts {
			it := c.item(base, l)
			if seenConflicts[it.ID] {
				continue
			}
			seenConflicts[it.ID] = true
			items = append(items, it)
		}
		if t := st.Results.Tests; t.OK != nil && !*t.OK && t.Command != "" {
			add("tests_failed", t.Command)
		}
	}
	for _, notice := range personNotices {
		items = append(items, InboxItem{
			ID: notice.ID, Kind: "person_conflict", Session: notice.Session, OtherSession: notice.OtherSession,
			OtherPerson: notice.OtherPerson, Resource: notice.Resource, Detail: notice.Message,
			SuggestedOrder: notice.SuggestedOrder, Suggestions: notice.Suggestions, Since: notice.CreatedAt.Format(time.RFC3339),
		})
	}
	rank := map[string]int{"approval": 0, "question": 1, "person_conflict": 2, "conflict": 3, "tests_failed": 4}
	sort.SliceStable(items, func(i, j int) bool {
		if rank[items[i].Kind] != rank[items[j].Kind] {
			return rank[items[i].Kind] < rank[items[j].Kind]
		}
		ti, _ := time.Parse(time.RFC3339, items[i].Since)
		tj, _ := time.Parse(time.RFC3339, items[j].Since)
		if ti.Equal(tj) {
			return items[i].Session < items[j].Session
		}
		return ti.Before(tj)
	})
	return items
}

type inboxConflict struct {
	With  string          `json:"with"`
	Since json.RawMessage `json:"since"`
	Files []struct {
		Path  string          `json:"path"`
		Lines json.RawMessage `json:"lines"`
	} `json:"files"`
}

func (c inboxConflict) item(base InboxItem, l Lease) InboxItem {
	it := base
	it.Kind, it.OtherSession = "conflict", c.With
	var since string
	if json.Unmarshal(c.Since, &since) == nil {
		if _, err := time.Parse(time.RFC3339, since); err == nil {
			it.Since = since
		}
	}
	// One session can overlap several peers during the same state.
	// Include the peer and exact ranges, independent of report order.
	ranges := make([][2]string, 0, len(c.Files))
	for _, f := range c.Files {
		var lines string
		_ = json.Unmarshal(f.Lines, &lines)
		ranges = append(ranges, [2]string{f.Path, lines})
	}
	sort.Slice(ranges, func(i, j int) bool {
		if ranges[i][0] == ranges[j][0] {
			return ranges[i][1] < ranges[j][1]
		}
		return ranges[i][0] < ranges[j][0]
	})
	encoded, _ := json.Marshal([]any{l.ScopeKey, l.RepoID, base.Session, c.With, it.Since, ranges})
	sum := sha256.Sum256(encoded)
	it.ID = base.Session + "|conflict|" + hex.EncodeToString(sum[:])
	files := make([]string, 0, len(ranges))
	for _, r := range ranges {
		file := r[0]
		if r[1] != "" {
			file += ":" + r[1]
		}
		files = append(files, file)
	}
	it.Detail = c.With + ": " + strings.Join(files, ", ")
	return it
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}
