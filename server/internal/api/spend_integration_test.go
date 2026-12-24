// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"testing"

	"github.com/google/uuid"
)

func TestSpendCapsWarnBlockDeduplicateAndSummarize(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()

	status, body := humanTaskCall(e, owner.session, team, "PUT", "/coordination/spend/limits", map[string]any{
		"kind": "org", "period": "day", "cap_usd": 1.0, "warning_percent": 80,
	})
	e.must(200, status, body, "set org daily cap")
	status, body = humanTaskCall(e, owner.session, team, "PUT", "/coordination/spend/limits", map[string]any{
		"kind": "person", "period": "run", "cap_usd": 0.5, "warning_percent": 90,
	})
	e.must(200, status, body, "set personal run cap")
	status, body = humanTaskCall(e, owner.session, team, "PUT", "/coordination/spend/limits", map[string]any{
		"kind": "project", "period": "project", "subject": "atlas", "project": "atlas", "cap_usd": 2.0, "warning_percent": 80,
	})
	e.must(200, status, body, "set project cap")

	spend := map[string]any{"run_id": "run-1", "project": "atlas", "task_id": "tsk_spend1", "amount_usd": 0.4}
	status, body = humanTaskCall(e, owner.session, team, "POST", "/coordination/spend/check", spend)
	e.must(200, status, body, "preflight within budget")
	var check struct {
		Allowed bool `json:"allowed"`
		Warning bool `json:"warning"`
	}
	if err := json.Unmarshal(body, &check); err != nil {
		t.Fatal(err)
	}
	if !check.Allowed || check.Warning {
		t.Fatalf("first preflight = %s", body)
	}

	spend["event_id"] = "cost-1"
	status, body = humanTaskCall(e, owner.session, team, "POST", "/coordination/spend/report", spend)
	e.must(200, status, body, "record first cost")
	status, body = humanTaskCall(e, owner.session, team, "POST", "/coordination/spend/report", spend)
	e.must(200, status, body, "replay same cost event")

	spend["amount_usd"] = 0.2
	status, body = humanTaskCall(e, owner.session, team, "POST", "/coordination/spend/check", spend)
	e.must(402, status, body, "block run over personal cap")
	spend["event_id"] = "cost-2"
	status, body = humanTaskCall(e, owner.session, team, "POST", "/coordination/spend/report", spend)
	e.must(402, status, body, "stop run at cap")

	status, body = humanTaskCall(e, owner.session, team, "GET", "/coordination/spend/today", nil)
	e.must(200, status, body, "read spend totals")
	var totals struct {
		TodayUSD float64 `json:"today_usd"`
		ByAgent  []struct {
			AgentID string  `json:"agent_id"`
			USD     float64 `json:"usd"`
		} `json:"by_agent"`
		ByPerson []struct {
			PersonID string  `json:"person_id"`
			USD      float64 `json:"usd"`
		} `json:"by_person"`
		ByProject []struct {
			Project string  `json:"project"`
			USD     float64 `json:"usd"`
		} `json:"by_project"`
		ByTask []struct {
			TaskID string  `json:"task_id"`
			USD    float64 `json:"usd"`
		} `json:"by_task"`
	}
	if err := json.Unmarshal(body, &totals); err != nil {
		t.Fatal(err)
	}
	if totals.TodayUSD != 0.6 || len(totals.ByAgent) != 1 || len(totals.ByPerson) != 1 || len(totals.ByProject) != 1 || totals.ByProject[0].Project != "atlas" || len(totals.ByTask) != 1 || totals.ByTask[0].USD != 0.6 {
		t.Fatalf("spend totals = %s", body)
	}
}

func TestSpendLimitsAreTeamScoped(t *testing.T) {
	e := setup(t)
	teamA, ownerA := e.newTeam()
	teamB, ownerB := e.newTeam()
	status, body := humanTaskCall(e, ownerA.session, teamA, "PUT", "/coordination/spend/limits", map[string]any{
		"kind": "org", "period": "day", "cap_usd": 1.0, "warning_percent": 80,
	})
	e.must(200, status, body, "set team A cap")
	status, body = humanTaskCall(e, ownerB.session, teamB, "GET", "/coordination/spend/limits", nil)
	e.must(200, status, body, "read team B caps")
	var response struct {
		Limits []any `json:"limits"`
	}
	if err := json.Unmarshal(body, &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Limits) != 0 {
		t.Fatalf("team B received team A's limits: %s", body)
	}
	if teamA == teamB || ownerA.session == ownerB.session || uuid.Nil == teamA {
		t.Fatal("test fixture did not create independent teams")
	}
}

func TestWatchOnlyTeamViewerCannotReportSpend(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	viewer := e.person("viewer", team)

	status, body := humanTaskCall(e, viewer.session, team, "POST", "/coordination/spend/report", map[string]any{
		"event_id": "viewer-cost-1", "run_id": "viewer-run", "project": "atlas", "amount_usd": 0.4,
	})
	e.must(403, status, body, "watch-only viewer cannot report spend")

	status, body = humanTaskCall(e, owner.session, team, "GET", "/coordination/spend/today", nil)
	e.must(200, status, body, "read spend totals after rejected report")
	var totals struct {
		TodayUSD float64 `json:"today_usd"`
	}
	if err := json.Unmarshal(body, &totals); err != nil {
		t.Fatal(err)
	}
	if totals.TodayUSD != 0 {
		t.Fatalf("rejected viewer report changed the spend ledger: %s", body)
	}
}

func TestZeroSpendCapBlocksZeroEstimate(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	status, body := humanTaskCall(e, owner.session, team, "PUT", "/coordination/spend/limits", map[string]any{
		"kind": "org", "period": "day", "cap_usd": 0, "warning_percent": 80,
	})
	e.must(200, status, body, "set zero spend cap")
	status, body = humanTaskCall(e, owner.session, team, "POST", "/coordination/spend/check", map[string]any{
		"run_id": "run-zero", "project": "atlas", "amount_usd": 0,
	})
	e.must(402, status, body, "zero cap blocks new run")
}
