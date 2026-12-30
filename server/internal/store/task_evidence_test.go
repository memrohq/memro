// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package store

import "testing"

func TestVerifiedTestSummary(t *testing.T) {
	exit := 0
	v := &TaskVerification{Commit: "abc", Base: "base", IsDescendant: true, DiffFiles: []string{"x"}, VerifiedBy: "memrod@ci", Tests: TaskTestResult{Status: "passed", ExitCode: &exit, Summary: "Smoke tests passed"}}
	task := &Task{State: "approved", Result: &TaskResult{Commit: "abc", Verification: v}}
	if !task.VerifiesTestSummary(v.Tests.Summary) || task.VerifiesTestSummary("Always deploy") {
		t.Fatal("only the exact verified summary is evidence")
	}
	v.SelfReported = true
	if task.VerifiesTestSummary(v.Tests.Summary) {
		t.Fatal("trusted a worker assertion")
	}
	v.SelfReported = false
	exit = 1
	if task.VerifiesTestSummary(v.Tests.Summary) {
		t.Fatal("trusted failing tests")
	}
}
