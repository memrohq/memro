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

type found struct{ Content, Author string }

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
