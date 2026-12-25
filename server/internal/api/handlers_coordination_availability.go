// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/memrohq/memro/server/internal/store"
)

var availabilityDays = map[string]bool{
	"monday": true, "tuesday": true, "wednesday": true, "thursday": true,
	"friday": true, "saturday": true, "sunday": true,
}

func validatePersonAvailability(timezone string, hours store.WorkingHours, away bool, until *time.Time, message string) error {
	if strings.TrimSpace(timezone) == "" {
		return fmt.Errorf("timezone is required")
	}
	if _, err := time.LoadLocation(timezone); err != nil {
		return fmt.Errorf("timezone must be a valid IANA time zone")
	}
	if !away && (until != nil || strings.TrimSpace(message) != "") {
		return fmt.Errorf("away_until and away_message require away=true")
	}
	if until != nil && !until.After(time.Now()) {
		return fmt.Errorf("away_until must be in the future")
	}
	if len(message) > 140 {
		return fmt.Errorf("away_message must be at most 140 characters")
	}
	for day, intervals := range hours {
		if !availabilityDays[day] {
			return fmt.Errorf("working_hours has unknown day %q", day)
		}
		bounds := make([][2]int, 0, len(intervals))
		for _, interval := range intervals {
			start, err := time.Parse("15:04", interval.Start)
			if err != nil {
				return fmt.Errorf("%s start must use HH:MM", day)
			}
			end, err := time.Parse("15:04", interval.End)
			if err != nil {
				return fmt.Errorf("%s end must use HH:MM", day)
			}
			startMinute := start.Hour()*60 + start.Minute()
			endMinute := end.Hour()*60 + end.Minute()
			if endMinute <= startMinute {
				return fmt.Errorf("%s intervals must end after they start on the same day", day)
			}
			bounds = append(bounds, [2]int{startMinute, endMinute})
		}
		sort.Slice(bounds, func(i, j int) bool { return bounds[i][0] < bounds[j][0] })
		for i := 1; i < len(bounds); i++ {
			if bounds[i][0] < bounds[i-1][1] {
				return fmt.Errorf("%s intervals cannot overlap", day)
			}
		}
	}
	return nil
}

func (s *Server) coordinationProjectAvailability(w http.ResponseWriter, r *http.Request) {
	a, project, ok := s.coordinationOwnershipProject(w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		availability, err := s.store.CoordinationProjectAvailabilities(r.Context(), project)
		if err != nil {
			taskInternalError(w, "Failed to list project availability", err)
			return
		}
		writeRedactedJSON(w, http.StatusOK, map[string]any{"availability": availability})
		return
	}
	if r.Method != http.MethodPut {
		httpError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if a.UserID == nil {
		httpError(w, http.StatusForbidden, "A person session is required to set availability")
		return
	}
	var req struct {
		Timezone     string             `json:"timezone"`
		WorkingHours store.WorkingHours `json:"working_hours"`
		Away         bool               `json:"away"`
		AwayUntil    *time.Time         `json:"away_until"`
		AwayMessage  string             `json:"away_message"`
	}
	if err := decodeRedactedJSON(body(r), &req); err != nil {
		httpError(w, http.StatusBadRequest, "Invalid JSON body: "+err.Error())
		return
	}
	req.Timezone = strings.TrimSpace(req.Timezone)
	req.AwayMessage = strings.TrimSpace(req.AwayMessage)
	if err := validatePersonAvailability(req.Timezone, req.WorkingHours, req.Away, req.AwayUntil, req.AwayMessage); err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.store.SetCoordinationPersonAvailability(r.Context(), project.TenantID, *a.UserID, req.Timezone, req.WorkingHours, req.Away, req.AwayUntil, req.AwayMessage); err != nil {
		taskInternalError(w, "Failed to save person availability", err)
		return
	}
	s.changed(store.CoordinationProjectScope(project.TenantID, project.RepoID))
	resource := project.CanonicalRepo
	s.auditChange(r, a, "coordination.availability.update", &resource, nil, map[string]any{"timezone": req.Timezone, "working_hours": req.WorkingHours, "away": req.Away, "away_until": req.AwayUntil}, "person updated project-visible availability")
	writeRedactedJSON(w, http.StatusOK, map[string]any{"availability": store.CoordinationPersonAvailability{
		UserID: *a.UserID, Timezone: req.Timezone, WorkingHours: req.WorkingHours, Away: req.Away,
		AwayUntil: req.AwayUntil, AwayMessage: req.AwayMessage, UpdatedAt: time.Now().UTC(),
	}})
}
