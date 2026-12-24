// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestProjectAvailabilityIsVisibleAndSkipsAwayHandoffReceiver(t *testing.T) {
	e := setup(t)
	team, owner := e.newTeam()
	awayMember := e.person("member", team)
	availableMember := e.person("member", team)
	outsider := e.person("member", team)
	repoID := registerSharedCoordinationProject(t, e, owner)
	grantCoordinationProject(t, e, owner, repoID, awayMember, true)
	grantCoordinationProject(t, e, owner, repoID, availableMember, true)

	setOwner := func(resource string, member teammate) {
		t.Helper()
		status, body := taskCall(e, owner.key, "codex:owner", "PUT", "/coordination/projects/"+repoID+"/ownership", map[string]any{
			"resource": resource, "owner_user_id": member.user.String(),
		})
		e.must(200, status, body, "set project path owner")
	}
	setOwner("memro/cli", awayMember)
	setOwner("memro/server", availableMember)
	availabilityPath := "/coordination/projects/" + repoID + "/availability"
	awayUntil := time.Now().UTC().Add(24 * time.Hour).Format(time.RFC3339)
	status, body := taskCall(e, awayMember.key, "codex:away-member", "PUT", availabilityPath, map[string]any{
		"timezone": "Asia/Kolkata", "working_hours": map[string]any{
			"monday": []map[string]string{{"start": "09:00", "end": "17:00"}},
		}, "away": true, "away_until": awayUntil, "away_message": "Back tomorrow",
	})
	e.must(200, status, body, "set away member availability")
	status, body = taskCall(e, availableMember.key, "codex:available-member", "PUT", availabilityPath, map[string]any{
		"timezone": "Europe/London", "working_hours": map[string]any{
			"monday": []map[string]string{{"start": "08:30", "end": "16:30"}},
		}, "away": false,
	})
	e.must(200, status, body, "set available member hours")

	status, body = taskCall(e, owner.key, "codex:owner", "GET", availabilityPath, nil)
	e.must(200, status, body, "view project member availability")
	var list struct {
		Availability []struct {
			UserID       uuid.UUID `json:"user_id"`
			Timezone     string    `json:"timezone"`
			Away         bool      `json:"away"`
			AwayMessage  string    `json:"away_message"`
			WorkingHours map[string][]struct {
				Start string `json:"start"`
				End   string `json:"end"`
			} `json:"working_hours"`
		} `json:"availability"`
	}
	if err := json.Unmarshal(body, &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Availability) != 2 {
		t.Fatalf("project availability list = %+v", list.Availability)
	}
	status, body = taskCall(e, outsider.key, "codex:outsider", "GET", availabilityPath, nil)
	e.must(403, status, body, "deny non-project member availability read")

	status, body = taskCall(e, owner.key, "codex:owner", "GET", "/coordination/projects/"+repoID+"/ownership?resource=memro/cli/index.js", nil)
	e.must(200, status, body, "resolve owner availability")
	var lookup struct {
		Owner *struct {
			OwnerUserID  uuid.UUID `json:"owner_user_id"`
			Availability *struct {
				Timezone    string `json:"timezone"`
				Away        bool   `json:"away"`
				AwayMessage string `json:"away_message"`
			} `json:"availability"`
		} `json:"owner"`
	}
	if err := json.Unmarshal(body, &lookup); err != nil {
		t.Fatal(err)
	}
	if lookup.Owner == nil || lookup.Owner.OwnerUserID != awayMember.user || lookup.Owner.Availability == nil ||
		!lookup.Owner.Availability.Away || lookup.Owner.Availability.AwayMessage != "Back tomorrow" {
		t.Fatalf("path owner availability = %+v", lookup.Owner)
	}

	createTask := func(title, resource string) {
		t.Helper()
		status, body := taskCall(e, owner.key, "codex:owner", "POST", "/coordination/tasks", map[string]any{
			"repo": "memro", "title": title + " " + fmt.Sprint(t.Name()), "brief": "receiver suggestion path", "paths": []string{resource}, "assignee": "codex:owner", "allow_duplicate": true,
		})
		e.must(201, status, body, "create task for handoff suggestion")
	}
	createTask("away owned path", "memro/cli/a.js")
	createTask("available owned path", "memro/server/b.go")
	status, body = taskCall(e, owner.key, "codex:owner", "POST", "/coordination/projects/"+repoID+"/handoffs", map[string]any{
		"summary": "Please take these paths.",
	})
	e.must(200, status, body, "suggest a receiver who is not away")
	var handoff struct {
		SuggestedReceiverID uuid.UUID `json:"suggested_receiver_id"`
	}
	if err := json.Unmarshal(body, &handoff); err != nil {
		t.Fatal(err)
	}
	if handoff.SuggestedReceiverID != availableMember.user {
		t.Fatalf("suggested receiver = %s, want available member %s", handoff.SuggestedReceiverID, availableMember.user)
	}
}
