// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"slices"
	"testing"
)

// #300: a rule promoted to the team reaches every member's agents through
// /rules (which the hooks show at every prompt); an unpromoted rule doesn't.
func TestTeamRulesReachEveryMembersAgents(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "projects", "projects": []string{shop}}, 200)
	asha := e.person("member", team)
	ben := e.person("member", team)
	outsiderTeam, _ := e.newTeam()
	outsider := e.person("member", outsiderTeam)
	ashaKey := e.personalKey(asha)

	rule := func(text string) string {
		id, _ := e.keySaveWith(ashaKey, map[string]any{"content": "Rule for shop: " + text, "memory_type": "procedural",
			"project_id": shop, "metadata": map[string]any{"source": "memro-hook", "repo": "shop"}})
		return id
	}
	shared := rule("refunds need a second approval")
	_ = rule("Asha's own: try the new refund UI first")
	code, body := e.do(nil, "", "POST", "/teams/"+team.String()+"/memories/"+shared+"/promote",
		j(map[string]any{"project_id": shop, "reason": "Team refund policy"}), bearer(ashaKey))
	e.must(200, code, body, "promote the rule to the team")

	rules := func(key string) []string {
		t.Helper()
		var got []struct {
			Content string `json:"content"`
		}
		if err := json.Unmarshal(e.keyGet(key, "/rules?repo=shop"), &got); err != nil {
			t.Fatal(err)
		}
		out := []string{}
		for _, r := range got {
			out = append(out, r.Content)
		}
		return out
	}
	teamRule, ownRule := "Rule for shop: refunds need a second approval", "Rule for shop: Asha's own: try the new refund UI first"
	if got := rules(ben.key); !slices.Contains(got, teamRule) || slices.Contains(got, ownRule) {
		t.Fatalf("a teammate's rules = %q, want the promoted rule and not the personal one", got)
	}
	if got := rules(ashaKey); !slices.Contains(got, teamRule) || !slices.Contains(got, ownRule) {
		t.Fatalf("the author's rules = %q", got)
	}
	if got := rules(outsider.key); slices.Contains(got, teamRule) {
		t.Fatalf("another team saw the rule: %q", got)
	}
	// Recall says where each memory comes from.
	for _, r := range e.keySearch(ben.key, "refunds second approval", shop) {
		if r.Content == teamRule && (r.Scope != "team" || r.Author != asha.email) {
			t.Fatalf("team rule in recall: scope %q author %q", r.Scope, r.Author)
		}
	}
	for _, r := range e.keySearch(ashaKey, "refund UI", shop) {
		if r.Content == ownRule && r.Scope != "personal" {
			t.Fatalf("personal rule in recall: scope %q", r.Scope)
		}
	}
}
