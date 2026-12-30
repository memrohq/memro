// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

// One pass of the hourly jobs, for tests.
var (
	RecheckDomains = (*Server).recheckDomains
	AdvanceTrials  = (*Server).advanceTrials
	// One pass of the orphaned-task check (#515), for tests.
	ReportOrphanedTasks = (*Server).reportOrphanedTasks
)
