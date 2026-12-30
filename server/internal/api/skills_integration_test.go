// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"sync"
	"testing"
)

type listedSkill struct {
	ID     string  `json:"id"`
	TeamID *string `json:"team_id"`
	Mine   bool    `json:"mine"`
	Name   string  `json:"name"`
	File   string  `json:"file"`
	From   string  `json:"from"`
}

func (e *env) skills(key string) []listedSkill {
	e.t.Helper()
	var out struct{ Skills []listedSkill }
	if err := json.Unmarshal(e.keyGet(key, "/skills"), &out); err != nil {
		e.t.Fatal(err)
	}
	return out.Skills
}

func (e *env) putSkill(key, name, file string, want int) string {
	e.t.Helper()
	code, b := e.do(nil, "", "PUT", "/skills/"+name, j(map[string]any{"description": "Deploy the shop.", "file": file, "from": "hermes"}),
		map[string]string{"Authorization": "Bearer " + key})
	e.must(want, code, b, "save skill "+name)
	var m struct{ ID string }
	_ = json.Unmarshal(b, &m)
	return m.ID
}

func TestSkillsAreReplacedAndValidated(t *testing.T) {
	e := setup(t)
	key := e.personalKey(e.person(""))
	first := e.putSkill(key, "deploy-shop", "v1", 200)
	if again := e.putSkill(key, "deploy-shop", "v1", 200); again != first {
		t.Fatalf("an unchanged skill was saved again: %s, %s", first, again)
	}
	e.putSkill(key, "deploy-shop", "v2", 200) // the same description: not a duplicate
	if got := e.skills(key); len(got) != 1 || got[0].File != "v2" || got[0].From != "hermes" || !got[0].Mine {
		t.Fatalf("skills = %+v", got)
	}
	e.putSkill(key, "Deploy", "v1", 400)
	e.putSkill(key, "con.md", "v1", 400)
	e.putSkill(key, "deploy.", "v1", 400)
	e.putSkill(key, "a..b", "v1", 400)
	e.putSkill(key, "empty", " ", 400)
	e.putSkill(key, "leaky", "Authorization: Bearer memro_sk_0123456789abcdef0123456789abcdef", 422)
	if other := e.skills(e.personalKey(e.person(""))); len(other) != 0 {
		t.Fatalf("another person sees %+v", other)
	}
}

// Skills are instructions a teammate's agents follow: only a signed-in person
// may share one, and an edit has to be shared again.
func TestTeamSkillsNeedAPerson(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "projects", "projects": []string{shop}}, 200)
	asha, ben := e.person("member", team), e.person("member", team)

	// Saved with a team key, a skill is still the person's own.
	id := e.putSkill(asha.key, "deploy-shop", "v1", 200)
	if got := e.skills(ben.key); len(got) != 0 {
		t.Fatalf("a teammate sees an unshared skill: %+v", got)
	}
	status, body := e.do(nil, "", "POST", "/memory", j(map[string]any{"content": "Skill sneaky: x", "memory_type": "procedural", "project_id": shop,
		"metadata": map[string]any{"source": "memro-skill", "skill": map[string]any{"name": "sneaky", "description": "x", "file": "x"}}}), map[string]string{"Authorization": "Bearer " + asha.key})
	e.must(400, status, body, "plain memory cannot bypass skill validation")
	if got := e.skills(ben.key); len(got) != 0 {
		t.Fatalf("a skill saved as a plain memory reached the team: %+v", got)
	}

	share := func(token string, want int) {
		t.Helper()
		code, b := e.do(nil, "", "POST", "/teams/"+team.String()+"/memories/"+id+"/promote",
			j(map[string]any{"project_id": shop, "reason": "We all deploy this way."}), map[string]string{"Authorization": "Bearer " + token})
		e.must(want, code, b, "share the skill")
	}
	share(asha.key, 403)
	share(e.personalKey(asha), 403)
	share(ben.session, 404) // not Ben's to share
	share(asha.session, 200)
	if got := e.skills(ben.key); len(got) != 1 || got[0].File != "v1" || got[0].Mine || got[0].TeamID == nil {
		t.Fatalf("shared skills = %+v", got)
	}

	// A new version by Asha's agent stays hers; the team keeps what she shared.
	e.putSkill(asha.key, "deploy-shop", "v2", 200)
	if got := e.skills(ben.key); len(got) != 1 || got[0].File != "v1" {
		t.Fatalf("team skills after an edit = %+v", got)
	}
	code, b := e.do(nil, "", "PUT", "/memory/"+id, j(map[string]any{"content": "Skill deploy-shop: something else"}), map[string]string{"Authorization": "Bearer " + asha.key})
	e.must(200, code, b, "edit the shared memory")
	if got := e.skills(ben.key); len(got) != 0 {
		t.Fatalf("an edited skill is still shared: %+v", got)
	}
}

func TestConcurrentSkillWritesKeepOnePrivateCopy(t *testing.T) {
	e := setup(t)
	key := e.personalKey(e.person(""))
	var wg sync.WaitGroup
	for _, text := range []string{"one", "two", "three", "four"} {
		wg.Go(func() {
			status, b := e.do(nil, "", "PUT", "/skills/ship", j(map[string]any{"description": "Ship", "file": text}), map[string]string{"Authorization": "Bearer " + key})
			if status != 200 {
				t.Errorf("upload returned %d: %s", status, b)
			}
		})
	}
	wg.Wait()
	if got := e.skills(key); len(got) != 1 || !got[0].Mine || got[0].TeamID != nil {
		t.Fatalf("copies: %+v", got)
	}
}

func TestBulkApprovalDoesNotIncludeSkills(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "all"}, 200)
	author := e.person("member", team)
	e.putSkill(author.key, "private-guide", "do not share", 200)
	e.keySave(e.personalKey(author), "ordinary decision", shop, "semantic")
	status, b := e.do(nil, "", "POST", "/teams/"+team.String()+"/memories/share", j(map[string]any{"all": true}), map[string]string{"Authorization": "Bearer " + author.session})
	e.must(200, status, b, "preview")
	var result struct {
		Count  int
		Sample []string
	}
	if err := json.Unmarshal(b, &result); err != nil || result.Count != 1 || len(result.Sample) != 1 || result.Sample[0] != "ordinary decision" {
		t.Fatalf("preview %s: %v", b, err)
	}
}
