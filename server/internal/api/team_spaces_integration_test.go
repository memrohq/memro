// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

// Team spaces (ADR 0045): each person keeps their own account and key; a key
// made for a team shares what the team's policy covers, attributed to its
// author, and the team's agents coordinate in one scope.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/internal/store"
)

type teammate struct {
	email, session, key string
	user                uuid.UUID
}

// newTeam makes an organisation owned by a fresh user and returns it with its owner.
func (e *env) newTeam() (uuid.UUID, teammate) {
	e.t.Helper()
	owner := e.person("")
	m, _, err := e.st.CreateOrg(context.Background(), "Shop team", owner.user, "", store.TenantLimits{Plan: "enterprise"})
	if err != nil {
		e.t.Fatal(err)
	}
	owner.key = e.teamKey(owner, m.TenantID, 200)
	return m.TenantID, owner
}

// person is a signed-up user with a dashboard session; with a role they join team.
func (e *env) person(role string, team ...uuid.UUID) teammate {
	e.t.Helper()
	email := fmt.Sprintf("p-%s@example.com", uuid.NewString()[:8])
	_, session := e.dashboardSession(email)
	u, err := e.st.GetUserByEmail(context.Background(), email, uuid.Nil)
	if err != nil || u == nil {
		e.t.Fatalf("user: %v", err)
	}
	p := teammate{email: email, session: session, user: u.ID}
	if role != "" {
		if err := e.st.AddMember(context.Background(), team[0], u.ID, role); err != nil {
			e.t.Fatal(err)
		}
		p.key = e.teamKey(p, team[0], 200)
	}
	return p
}

func (e *env) teamKey(p teammate, team uuid.UUID, want int) string {
	e.t.Helper()
	code, b := e.do(nil, "", "POST", "/api-keys", j(map[string]any{"name": "team", "team_id": team}),
		map[string]string{"Authorization": "Bearer " + p.session})
	e.must(want, code, b, "create team key")
	var k struct{ Key string }
	_ = json.Unmarshal(b, &k)
	return k.Key
}

func (e *env) personalKey(p teammate) string {
	e.t.Helper()
	code, b := e.do(nil, "", "POST", "/api-keys", j(map[string]any{"name": "personal"}), map[string]string{"Authorization": "Bearer " + p.session})
	e.must(200, code, b, "create personal key")
	var k struct{ Key string }
	_ = json.Unmarshal(b, &k)
	return k.Key
}

func (e *env) keySave(key, content, project, memType string) {
	e.t.Helper()
	req := map[string]any{"content": content, "memory_type": memType}
	if project != "" {
		req["project_id"] = project
	}
	code, b := e.do(nil, "", "POST", "/memory", j(req), map[string]string{"Authorization": "Bearer " + key})
	e.must(200, code, b, "save "+content)
}

type found struct{ Content, Author, Scope string }

func (e *env) keySearch(key, query, project string) []found {
	e.t.Helper()
	path := "/search?mode=keyword&limit=50&query=" + url.QueryEscape(query)
	if project != "" {
		path += "&project_id=" + url.QueryEscape(project)
	}
	code, b := e.do(nil, "", "GET", path, nil, map[string]string{"Authorization": "Bearer " + key})
	e.must(200, code, b, "search "+query)
	var r struct{ Results []found }
	_ = json.Unmarshal(b, &r)
	return r.Results
}

func contents(fs []found) []string {
	out := make([]string, len(fs))
	for i, f := range fs {
		out[i] = f.Content
	}
	return out
}

func (e *env) setSharing(owner teammate, team uuid.UUID, policy map[string]any, want int) {
	e.t.Helper()
	code, b := e.do(nil, "", "PUT", "/tenant/"+team.String()+"/sharing", j(policy), map[string]string{"Authorization": "Bearer " + owner.session})
	e.must(want, code, b, "set sharing")
}

const shop, blog = "github.com/acme/shop", "github.com/acme/blog"

func TestTeamSharesOnlyWhatThePolicyCovers(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	asha := e.person("member", team)
	ben := e.person("member", team)

	stripe := "Shop checkout uses Stripe webhooks."
	notion := "Blog drafts live in Notion webhooks."
	tabs := "Asha prefers tabs in webhooks code."
	global := "Every webhooks change needs a changelog entry."
	e.keySave(asha.key, stripe, shop, "semantic")
	e.keySave(asha.key, notion, blog, "semantic")
	e.keySave(asha.key, tabs, shop, "profile")
	e.keySave(asha.key, global, "", "semantic")

	// No policy yet: projects mode with none listed shares nothing.
	if got := contents(e.keySearch(ben.key, "webhooks", shop)); len(got) != 0 {
		t.Fatalf("nothing is shared before the owner chooses, got %q", got)
	}

	e.setSharing(owner, team, map[string]any{"mode": "projects", "projects": []string{shop}}, 200)
	got := e.keySearch(ben.key, "webhooks", shop)
	if !slices.Contains(contents(got), stripe) {
		t.Fatalf("Ben should find Asha's shop decision, got %q", contents(got))
	}
	for _, f := range got {
		if f.Content == stripe && f.Author != asha.email {
			t.Fatalf("author = %q, want %q", f.Author, asha.email)
		}
		if f.Content == tabs || f.Content == notion || f.Content == global {
			t.Fatalf("not covered by the policy but found: %q", f.Content)
		}
	}
	if got := contents(e.keySearch(ben.key, "webhooks", blog)); slices.Contains(got, notion) {
		t.Fatal("blog isn't a listed project")
	}

	// Changing the policy applies at once.
	e.setSharing(owner, team, map[string]any{"mode": "all"}, 200)
	if got := contents(e.keySearch(ben.key, "webhooks", blog)); !slices.Contains(got, notion) || !slices.Contains(got, global) {
		t.Fatalf("all memory: blog and global decisions are shared, got %q", got)
	}
	if got := contents(e.keySearch(ben.key, "webhooks", shop)); slices.Contains(got, tabs) {
		t.Fatal("a profile memory is never shared")
	}

	// A member can't change the policy.
	e.setSharing(ben, team, map[string]any{"mode": "all"}, 403)
}

func TestTeamNeverSharesPersonalOrPreJoinMemory(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "all"}, 200)
	asha := e.person("", team)
	before := "Asha's side project deploys on Fly invoices."
	e.keySave(e.personalKey(asha), before, shop, "semantic")
	if err := e.st.AddMember(context.Background(), team, asha.user, "member"); err != nil {
		t.Fatal(err)
	}
	asha.key = e.teamKey(asha, team, 200)
	ben := e.person("member", team)
	if got := contents(e.keySearch(ben.key, "invoices", shop)); slices.Contains(got, before) {
		t.Fatal("memory saved before joining (personal key) is not shared")
	}
	outsider := e.person("")
	e.teamKey(outsider, team, 403)
}

func TestViewersReadButDontWriteAndRemovedMembersLoseTheTeam(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "projects", "all_projects": true}, 200)
	asha := e.person("member", team)
	vic := e.person("viewer", team)
	decision := "Shop retries payments three times."
	e.keySave(asha.key, decision, shop, "semantic")

	if got := contents(e.keySearch(vic.key, "payments", shop)); !slices.Contains(got, decision) {
		t.Fatalf("a viewer reads shared memory, got %q", got)
	}
	vicNote := "Viewer note about payments refunds."
	e.keySave(vic.key, vicNote, shop, "semantic")
	if got := contents(e.keySearch(asha.key, "payments", shop)); slices.Contains(got, vicNote) {
		t.Fatal("a viewer's saves stay personal")
	}
	code, b := e.do(nil, "", "POST", "/coordination/claim", j(map[string]any{"resource": "shop/pay.go", "session_id": "codex:vic"}),
		map[string]string{"Authorization": "Bearer " + vic.key})
	e.must(403, code, b, "a viewer can't claim")

	// Removing Asha stops her agents at once on this server.
	code, b = e.do(nil, "", "DELETE", "/tenant/"+team.String()+"/members/"+asha.user.String(), nil,
		map[string]string{"Authorization": "Bearer " + owner.session})
	e.must(204, code, b, "remove Asha")
	if got := contents(e.keySearch(asha.key, "payments", shop)); slices.Contains(got, vicNote) || len(got) != 1 {
		t.Fatalf("removed: Asha sees only her own memories, got %q", got)
	}
	later := "Asha's later payments idea."
	e.keySave(asha.key, later, shop, "semantic")
	if got := contents(e.keySearch(vic.key, "payments", shop)); slices.Contains(got, later) {
		t.Fatal("a removed member's new saves don't reach the team")
	}
}

// Ten people on separate machines, mixed agents, one shared project and one
// that isn't listed (ADR 0045 tests).
func TestTenMembersShareOneProject(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "projects", "projects": []string{shop}}, 200)
	tools := []string{"claude-code", "codex", "cursor", "opencode", "gemini"}
	members := make([]teammate, 10)
	for i := range members {
		members[i] = e.person("member", team)
		e.keySave(members[i].key, fmt.Sprintf("Decision %d about the shop ledger.", i), shop, "semantic")
		e.keySave(members[i].key, fmt.Sprintf("Private %d note about the blog ledger.", i), blog, "semantic")
	}
	for i, m := range members {
		got := contents(e.keySearch(m.key, "ledger", shop))
		for k := range members {
			if !slices.Contains(got, fmt.Sprintf("Decision %d about the shop ledger.", k)) {
				t.Fatalf("member %d misses member %d's shared decision: %q", i, k, got)
			}
		}
		blogs := contents(e.keySearch(m.key, "ledger", blog))
		for k := range members {
			if k != i && slices.Contains(blogs, fmt.Sprintf("Private %d note about the blog ledger.", k)) {
				t.Fatalf("member %d sees member %d's unlisted project", i, k)
			}
		}
	}

	// Claims: every member's agents coordinate in one scope.
	claim := func(key, session string) map[string]any {
		code, b := e.do(nil, "", "POST", "/coordination/claim", j(map[string]any{"resource": "shop/ledger.go", "session_id": session}),
			map[string]string{"Authorization": "Bearer " + key})
		e.must(200, code, b, "claim")
		var r map[string]any
		_ = json.Unmarshal(b, &r)
		return r
	}
	if r := claim(members[0].key, tools[0]+":m0"); r["granted"] != true {
		t.Fatalf("first claim: %v", r)
	}
	if r := claim(members[1].key, tools[1]+":m1"); r["granted"] == true || r["holder_session"] != tools[0]+":m0" {
		t.Fatalf("a teammate's claim on the same file names the holder, got %v", r)
	}
	for i := 2; i < len(members); i++ {
		claim(members[i].key, fmt.Sprintf("%s:m%d", tools[i%len(tools)], i))
	}
	outsider := e.person("")
	if r := claim(e.personalKey(outsider), "claude-code:x"); r["granted"] != true {
		t.Fatal("someone outside the team has their own scope")
	}
	code, b := e.do(nil, "", "GET", "/coordination/active", nil, map[string]string{"Authorization": "Bearer " + members[9].key})
	e.must(200, code, b, "board")
	var board struct {
		Claims []struct {
			SessionID string `json:"session_id"`
		}
	}
	_ = json.Unmarshal(b, &board)
	if len(board.Claims) == 0 || board.Claims[0].SessionID != tools[0]+":m0" {
		t.Fatalf("the board shows the team's claims, got %s", b)
	}
}

func (e *env) keySaveWith(key string, req map[string]any) (id, agentID string) {
	e.t.Helper()
	code, b := e.do(nil, "", "POST", "/memory", j(req), map[string]string{"Authorization": "Bearer " + key})
	e.must(200, code, b, "save")
	var m struct {
		ID      string `json:"id"`
		AgentID string `json:"agent_id"`
	}
	_ = json.Unmarshal(b, &m)
	return m.ID, m.AgentID
}

func (e *env) keyGet(key, path string) []byte {
	e.t.Helper()
	code, b := e.do(nil, "", "GET", path, nil, map[string]string{"Authorization": "Bearer " + key})
	e.must(200, code, b, path)
	return b
}

func TestTeamMemoryInTemporalSearchAndTheMemoryList(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "projects", "projects": []string{shop}}, 200)
	asha, ben := e.person("member", team), e.person("member", team)
	decision := "Shop invoices are numbered per year."
	e.keySaveWith(asha.key, map[string]any{"content": decision, "memory_type": "semantic", "project_id": shop})
	_, benAgent := e.keySaveWith(ben.key, map[string]any{"content": "Ben's own invoices note.", "memory_type": "semantic", "project_id": shop})

	var temporal struct{ Results []found }
	_ = json.Unmarshal(e.keyGet(ben.key, "/search/temporal?query=invoices&project_id="+url.QueryEscape(shop)), &temporal)
	var tc []string
	for _, r := range temporal.Results {
		if r.Content == decision && (r.Author != asha.email || r.Scope != "team") {
			t.Fatalf("temporal attribution = %+v", r)
		}
		tc = append(tc, r.Content)
	}
	if !slices.Contains(tc, decision) {
		t.Fatalf("temporal search finds the teammate's decision, got %q", tc)
	}
	var list []found
	_ = json.Unmarshal(e.keyGet(ben.key, "/memory/agent/"+benAgent+"?project_id="+url.QueryEscape(shop)), &list)
	var lc []string
	for _, m := range list {
		if m.Content == decision && (m.Author != asha.email || m.Scope != "team") {
			t.Fatalf("list attribution = %+v", m)
		}
		lc = append(lc, m.Content)
	}
	if !slices.Contains(lc, decision) || !slices.Contains(lc, "Ben's own invoices note.") {
		t.Fatalf("the memory list shows own and shared memories, got %q", lc)
	}
}

func TestOwnersEditTeammatesMemoriesMembersDont(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "all"}, 200)
	asha, ben := e.person("member", team), e.person("member", team)
	id, _ := e.keySaveWith(asha.key, map[string]any{"content": "Shop ships on Tuesdays.", "memory_type": "semantic", "project_id": shop})

	code, b := e.do(nil, "", "PUT", "/memory/"+id, j(map[string]any{"content": "Shop ships on Mondays."}), map[string]string{"Authorization": "Bearer " + ben.key})
	e.must(404, code, b, "a member can't change a teammate's memory")
	code, b = e.do(nil, "", "PUT", "/memory/"+id, j(map[string]any{"content": "Shop ships on Wednesdays."}), map[string]string{"Authorization": "Bearer " + owner.key})
	e.must(200, code, b, "an owner can")
	got := e.keySearch(ben.key, "ships", shop)
	if len(got) != 1 || got[0].Content != "Shop ships on Wednesdays." || got[0].Author != asha.email {
		t.Fatalf("the edit replaces it in place and keeps Asha as the author, got %+v", got)
	}
	code, b = e.do(nil, "", "DELETE", "/memory/"+id, nil, map[string]string{"Authorization": "Bearer " + ben.key})
	if code == 200 || code == 204 {
		t.Fatalf("a member can't delete a teammate's memory: %d %s", code, b)
	}
}

func TestUpdatingAMemoryKeepsItsProject(t *testing.T) {
	e := setup(t)
	p := e.person("")
	key := e.personalKey(p)
	id, _ := e.keySaveWith(key, map[string]any{"content": "Shop uses Postgres replicas.", "memory_type": "semantic", "project_id": shop})
	code, b := e.do(nil, "", "PUT", "/memory/"+id, j(map[string]any{"content": "Shop uses Postgres read replicas."}), map[string]string{"Authorization": "Bearer " + key})
	e.must(200, code, b, "update")
	if got := contents(e.keySearch(key, "replicas", blog)); len(got) != 0 {
		t.Fatalf("an edited project memory stays in its project, found in blog: %q", got)
	}
	if got := contents(e.keySearch(key, "replicas", shop)); !slices.Contains(got, "Shop uses Postgres read replicas.") {
		t.Fatalf("and is still found in its own project, got %q", got)
	}
}

func TestTeamSharesByTopic(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "topics", "topics": []string{"deploy"}}, 200)
	asha, ben := e.person("member", team), e.person("member", team)
	tagged := "Deploys go out after the smoke tests pass."
	untagged := "Deploys of the blog are manual."
	e.keySaveWith(asha.key, map[string]any{"content": tagged, "memory_type": "semantic", "project_id": shop, "topics": []string{"deploy"}})
	e.keySaveWith(asha.key, map[string]any{"content": untagged, "memory_type": "semantic", "project_id": shop})
	got := contents(e.keySearch(ben.key, "deploys", shop))
	if !slices.Contains(got, tagged) || slices.Contains(got, untagged) {
		t.Fatalf("only the deploy topic is shared, got %q", got)
	}
	code, b := e.do(nil, "", "POST", "/memory", j(map[string]any{"content": "x", "topics": []string{"Not A Topic"}}), map[string]string{"Authorization": "Bearer " + asha.key})
	e.must(400, code, b, "topics are lower-case words")
}

func TestATeammatesNewerDecisionSupersedesOnlyInTheSameProject(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "all"}, 200)
	asha, ben := e.person("member", team), e.person("member", team)
	edges := func(newer, older string) (n int) {
		t.Helper()
		if err := e.st.Pool.QueryRow(context.Background(), `SELECT count(*) FROM memory_relations
			WHERE source_memory_id = $1 AND target_memory_id = $2 AND relation_type = 'updates'`, newer, older).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	save := func(key, content, project, when string) string {
		id, _ := e.keySaveWith(key, map[string]any{"content": content, "memory_type": "episodic", "project_id": project, "event_date": when})
		return id
	}
	older := save(asha.key, "I lived in that apartment for 6 months", shop, "2023-01-10T10:00:00Z")
	newer := save(ben.key, "I lived in that apartment for 2 years", shop, "2023-08-20T14:00:00Z")
	if edges(newer, older) == 0 {
		t.Fatal("Ben's newer memory should supersede Asha's in the same project")
	}
	elsewhere := save(asha.key, "I lived in that apartment for 6 months", blog, "2023-01-10T10:00:00Z")
	later := save(ben.key, "I lived in that apartment for 2 years", shop, "2023-09-01T10:00:00Z")
	if edges(later, elsewhere) != 0 {
		t.Fatal("a teammate's memory in another project is never superseded")
	}
	personal := e.personalKey(e.person("", team))
	outside := save(personal, "I lived in that apartment for 6 months", shop, "2023-01-10T10:00:00Z")
	if n := edges(save(ben.key, "I lived in that apartment for 3 years", shop, "2023-10-01T10:00:00Z"), outside); n != 0 {
		t.Fatal("someone outside the team is never superseded by it")
	}

	code, b := e.do(nil, "", "GET", "/search?mode=keyword&limit=20&query=apartment&project_id="+url.QueryEscape(shop), nil,
		map[string]string{"Authorization": "Bearer " + asha.key})
	e.must(200, code, b, "search")
	var r struct {
		Results []struct {
			MemoryID     string `json:"memory_id"`
			IsSuperseded bool   `json:"is_superseded"`
		}
	}
	_ = json.Unmarshal(b, &r)
	for _, res := range r.Results {
		if res.MemoryID == older && !res.IsSuperseded {
			t.Fatal("Asha's search shows her older memory as superseded by Ben's")
		}
	}
}

func TestConnectingAToolForATeam(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "all"}, 200)
	asha := e.person("member", team)
	e.keySave(asha.key, "Shop releases are cut on Thursdays.", shop, "semantic")
	ben := e.person("member", team)

	connect := func(p teammate, teamID any, want int) string {
		t.Helper()
		code, b := e.do(nil, "", "POST", "/auth/device/code", j(map[string]string{"client_name": "memro connect (test)"}), nil)
		e.must(200, code, b, "device code")
		var start struct {
			DeviceCode string `json:"device_code"`
			UserCode   string `json:"user_code"`
		}
		_ = json.Unmarshal(b, &start)
		req := map[string]any{"user_code": start.UserCode}
		if teamID != nil {
			req["team_id"] = teamID
		}
		code, b = e.do(nil, "", "POST", "/auth/device/approve", j(req), map[string]string{"Authorization": "Bearer " + p.session})
		e.must(want, code, b, "approve")
		if want != 200 {
			return ""
		}
		code, b = e.do(nil, "", "POST", "/auth/device/token", j(map[string]string{"device_code": start.DeviceCode}), nil)
		e.must(200, code, b, "token")
		var tok struct {
			APIKey string `json:"api_key"`
		}
		_ = json.Unmarshal(b, &tok)
		return tok.APIKey
	}
	teamKey := connect(ben, team, 200)
	if got := contents(e.keySearch(teamKey, "releases", shop)); !slices.Contains(got, "Shop releases are cut on Thursdays.") {
		t.Fatalf("a tool connected for the team reads its shared memory, got %q", got)
	}
	personal := connect(ben, nil, 200)
	if got := contents(e.keySearch(personal, "releases", shop)); len(got) != 0 {
		t.Fatalf("a personal connection doesn't, got %q", got)
	}
	connect(e.person(""), team, 403)
}

func TestKeyScopeAfterJoiningTeam(t *testing.T) {
	e := setup(t)
	team, _ := e.newTeam()
	person := e.person("")
	personal := e.personalKey(person)
	who := func(key string) map[string]any {
		t.Helper()
		code, b := e.do(nil, "", "GET", "/auth/whoami", nil, map[string]string{"Authorization": "Bearer " + key})
		e.must(200, code, b, "key scope")
		var got map[string]any
		if err := json.Unmarshal(b, &got); err != nil {
			t.Fatal(err)
		}
		return got
	}
	if got := who(personal); got["key_scope"] != "personal" || got["team_available"] == true {
		t.Fatalf("before joining: %v", got)
	}
	if err := e.st.AddMember(context.Background(), team, person.user, store.RoleMember); err != nil {
		t.Fatal(err)
	}
	if got := who(personal); got["key_scope"] != "personal" || got["team_available"] != true || got["team_name"] != nil || got["team_id"] != nil {
		t.Fatalf("personal key after joining: %v", got)
	}
	if got := who(e.teamKey(person, team, 200)); got["key_scope"] != "team" || got["team_name"] != "Shop team" || got["team_id"] != team.String() {
		t.Fatalf("team key: %v", got)
	}
	billing := e.person("")
	if err := e.st.AddMember(context.Background(), team, billing.user, store.RoleBilling); err != nil {
		t.Fatal(err)
	}
	if got := who(e.personalKey(billing)); got["team_available"] == true {
		t.Fatal("billing-only account offered a team")
	}
}

func TestSessionContextAttributesEveryNeighborIndependently(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	e.setSharing(owner, team, map[string]any{"mode": "all"}, 200)
	asha := e.person("member", team)
	session := uuid.NewString()
	shared, private := "Pineapple checkout decision.", "Different personal reminder."
	_, agent := e.keySaveWith(asha.key, map[string]any{"content": shared, "memory_type": "semantic", "session_id": session})
	e.keySaveWith(asha.key, map[string]any{"content": private, "memory_type": "profile", "session_id": session})
	var response struct{ Contexts []struct{ Items []found } }
	if err := json.Unmarshal(e.keyGet(asha.key, "/search?query=pineapple&mode=keyword&context_mode=session"), &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Contexts) != 1 || len(response.Contexts[0].Items) != 2 {
		t.Fatalf("expected the hit and its neighbor, got %+v", response)
	}
	want := []found{{Content: shared, Author: asha.email, Scope: "team"}, {Content: private, Scope: "personal"}}
	if !slices.Equal(response.Contexts[0].Items, want) {
		t.Fatalf("session attribution: %+v", response)
	}
	var list []found
	if err := json.Unmarshal(e.keyGet(asha.key, "/memory/agent/"+agent), &list); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(list, want[1]) {
		t.Fatalf("personal list attribution: %+v", list)
	}
}
