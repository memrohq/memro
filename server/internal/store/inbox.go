// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import (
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
	items := []InboxItem{}
	for _, l := range leases {
		session, ok := strings.CutPrefix(l.Resource, "agents/")
		if !ok || len(l.Status) == 0 {
			continue
		}
		var st struct {
			State         string `json:"state"`
			StateSince    string `json:"state_since"`
			Machine       string `json:"machine"`
			Task          string `json:"task"`
			Question      string `json:"question"`
			WaitingReason string `json:"waiting_reason"`
			RequestID     string `json:"request_id"`
			ActionDigest  string `json:"action_digest"`
			Approval      *struct {
				Tool    string `json:"tool"`
				Summary string `json:"summary"`
			} `json:"approval"`
			RunID      string          `json:"run_id"`
			AgentID    string          `json:"agent_id"`
			Generation json.RawMessage `json:"generation"`
			Conflicts  []struct {
				With  string `json:"with"`
				Files []struct {
					Path string `json:"path"`
				} `json:"files"`
			} `json:"conflicts"`
			Results struct {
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
		base := InboxItem{Session: session, Machine: st.Machine, Task: st.Task, Since: st.StateSince}
		var remote json.RawMessage
		if st.RunID != "" {
			remote, _ = json.Marshal(map[string]any{"run_id": st.RunID, "agent_id": st.AgentID, "session_id": session, "generation": st.Generation})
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
			files := make([]string, 0, len(c.Files))
			for _, f := range c.Files {
				files = append(files, f.Path)
			}
			add("conflict", c.With+": "+strings.Join(files, ", "))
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
		return ti.Before(tj)
	})
	return items
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}
