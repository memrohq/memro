// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"strings"
	"testing"
)

var decisionCases = []struct {
	name, old, next string
	conflict        bool
}{
	{"campaign region", "2026-11-28: The creative review is complete. LookStay ads run in Bengaluru only. Keep the photos from the previous campaign and review signups after the weekend.",
		"2026-12-15: The handoff for the new landing page is ready. LookStay ads: Bengaluru dropped in favor of Delhi and Mumbai. The analytics dashboard still needs a new filter.", true},
	{"deploy day", "The release notes go to support first. Production deploys happen on Fridays. Keep the on-call rotation in the calendar and add the migration checklist to the runbook.",
		"Security wants the old build archived. Production deploys moved to Tuesdays. The incident review cadence and the staging calendar stay the same.", true},
	{"billing owner", "The invoice spreadsheet is in the shared folder. Billing contact is Marco. Reconcile the export and send a receipt to finance when the bank confirms.",
		"The renewal reminder is already scheduled. Billing contact: Ana. The billing address and the renewal date stay the same.", true},
	{"short control", "Billing contact is Marco", "Billing contact is Ana", true},
	{"different subject, same project", "The acquisition work is ready. LookStay ads run in Bengaluru only. Refresh the campaign copy after the weekly review.",
		"Procurement confirmed travel. LookStay recruiting: Bengaluru dropped in favor of Delhi and Mumbai. Keep the interviews on the calendar.", false},
	{"different channel", "The dashboard is ready. LookStay search ads run in Bengaluru only. The landing page test ends next week.",
		"Reports are in the launch folder. LookStay display ads: Bengaluru dropped in favor of Delhi and Mumbai. Check the creative export tomorrow.", false},
	{"unscoped removal", "LookStay ads run in Bengaluru only. The campaign report will be emailed to finance once the cost data arrives.",
		"Bengaluru dropped in favor of Delhi and Mumbai. Recruiting will open two more interviews after the new role is approved.", false},
	{"value retained", "The spend sheet is complete. LookStay ads run in Bengaluru only. The report includes a notes tab with the winning creative.",
		"LookStay ads: Bengaluru remains active and Delhi is under consideration. Update the weekly report with the onboarding numbers.", false},
	{"proposal", "The creative team is ready. LookStay ads run in Bengaluru only. Keep the screenshots from the previous round for the retro.",
		"LookStay ads: Bengaluru dropped if the vendor agrees. For now the team is waiting for the quote and no rollout was approved.", false},
	{"same subject different attribute", "The operator signed off. Production deploys happen on Fridays. The next migration rehearsal has its own checklist.",
		"Production deploys migrated to Kubernetes. Operations confirmed the build logs have moved into a folder that support can read.", false},
	{"different owner slot", "The new contract is ready. Billing contact is Marco. The receipt still goes through the same accounting workflow.",
		"The first milestone is complete. Technical contact: Ana. Notify the program office after the kickoff and share the calendar.", false},
	{"refinement", "The invoice spreadsheet is in the shared folder. Billing contact is Marco. Reconcile the exported totals before the close.",
		"Billing contact: Marco for vendor invoices. The staging account has a separate export that must go to the project lead.", false},
	{"successive measurements", "The team finished the metrics pass. We processed 10 jobs on Monday. The report covers four additional worker queues.",
		"We processed 15 jobs on Tuesday. The team published the charts in the dashboard and fixed an unrelated staging alert.", false},
	{"current and historical in the same paragraph", "LookStay ads run in Bengaluru only. The status packet lists the photo refresh and the next invoice date.",
		"The old LookStay ads: Bengaluru dropped in favor of Delhi and Mumbai. LookStay ads run in Bengaluru only. Support will send a copy of the new runbook.", false},
	{"tentative question", "The invoice spreadsheet is ready. Billing contact is Marco. The receipt still goes through accounting.",
		"The renewal is next month. Billing contact: Ana? The owner should confirm that before we ship.", false},
	{"example", "The invoice spreadsheet is in the shared folder. Billing contact is Marco. Reconcile the export before Friday.",
		"The rollout discussion continues. Example: Billing contact: Ana. Verify the example text in the wiki before publishing.", false},
}

func TestDecisionCorpus(t *testing.T) {
	var tp, fp, fn, tn int
	for _, tc := range decisionCases {
		got := DetectContradiction(tc.old, tc.next) >= 0.7
		if reverse := DetectContradiction(tc.next, tc.old) >= 0.7; reverse != got {
			t.Errorf("asymmetric result for %s", tc.name)
		}
		switch {
		case got && tc.conflict:
			tp++
		case got:
			fp++
			t.Errorf("false positive: %s", tc.name)
		case tc.conflict:
			fn++
			t.Errorf("missed: %s", tc.name)
		default:
			tn++
		}
	}
	t.Logf("tp=%d fp=%d fn=%d tn=%d", tp, fp, fn, tn)
}

func BenchmarkDecisionLinkerEightCandidates(b *testing.B) {
	// No shared decision subject. Every comparison visits the full shortlist.
	source := strings.Repeat("The billing contact is Marco. A second billing contact is Ana. ", maxDecisionSentences)
	candidate := strings.Repeat("The support contact is Luis. A second support contact is Carmen. ", maxDecisionSentences)
	for b.Loop() {
		clauses := decisionClauses(source)
		_ = ftsWords(source, clauses)
		for range 8 {
			_ = decisionContradiction(source, candidate, clauses)
		}
	}
}
