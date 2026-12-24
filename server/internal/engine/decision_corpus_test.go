// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package engine

import (
	"testing"

	"github.com/memrohq/memro/server/internal/domain"
)

var realisticDecisionCases = []struct {
	name, old, next string
	update          bool
}{
	{"lookstay verbatim", "LookStay marketing decision (2026-11-28): paid ads focus on the Roommate Finder and room posts in Bengaluru only (Koramangala, HSR Layout, Bellandur, Whitefield, Marathahalli), not PG/apartment listings, because production had only 3 Bengaluru listings; ad videos AdBlrFlatmate, AdBlrRentPakka (humour hook \"bro rent next week pakka\") and AdBlrReplacement (\"Posted in 12 groups. 0 replies.\" → Post a room) live in marketing/reels/src/adsBlr.tsx and render to ~/Downloads/LookStay/reels/ads in portrait, square and landscape.", "LookStay growth decision (2026-12-15): owner acquisition focuses on Delhi and Mumbai; Bengaluru dropped (86 users but 0 published listings in GA, Nov 17–Dec 14). The Google Ads campaign \"LookStay - India - Android Installs\" (in the BainUP ads account, ₹100/day, install-volume bidding) was switched from Bengaluru + Gurugram to Delhi (union territory) + Mumbai city on 2026-12-15; review results around 2026-12-29.", true},
	{"production window", "Atlas release notes, 2026-10-02. The on-call lead wants time to respond; production deploys happen on Fridays after support signs off. Staging still deploys automatically (separate pipeline).", "Release handoff, 2026-10-27. Leave staging alone, and keep the existing sign-off. Production deploys moved to Tuesdays so the payments team is still around during the cutover.", true},
	{"retired cache", "We settled the ingestion cache for Beacon this morning: use Redis for deduplicating incoming events (short TTL); keep the snapshot format so the replay script still works.", "Beacon follow-up (2026-11-20). Replaced Redis with KeyDB for the ingestion cache after the benchmark. No schema changes expected; the traffic split starts tomorrow.", true},
	{"changed queue", "Invoice worker cutover is approved. For invoice delivery we use RabbitMQ (existing dashboards assume that broker); replay still has to honor the account id when a batch has failed.", "After the incident review, invoice delivery no longer uses RabbitMQ. The new path sends retries to SQS; keep the old dashboards online until Friday so support can compare the graphs.", true},
	{"runner package", "The desktop runner uses pnpm for dependency installs. The setup guide has a separate note on refreshing the registry certificate; don't fold that into the install script.", "Priya finished the Windows runner test this week. For desktop runner installs use npm instead of pnpm, now that the internal registry mirror supports it; leave the repo lockfile untouched until the next rollout.", true},
	{"venue focus", "Acquisition planning (2026-09-13). City campaign focus is on Lisbon for this round. Keep the rest of the creative copy from last month's trials; Porto is still a possible venue for the partner event.", "Paid city campaign update for October (approved). Focus on Madrid, not Lisbon, for the city campaign; the partner event planning and the copy review are separate.", true},
	{"redirect hostname", "Orion onboarding redirects point at join-old.orion.example. It's still in the CDN config, because the forms are waiting on approval. Leave the old fixture used by the docs generator.", "The Orion onboarding redirects were switched from join-old.orion.example to start.orion.example (change approved on Monday); docs generator keeps its test fixture until someone updates the golden screenshots.", true},
	{"region removed", "The batch image processor runs in Frankfurt only. Cloudwatch alerts go to the operations queue; training jobs use a separate tenant and budget.", "Routing handoff: Frankfurt dropped for the batch image processor after the queue backlog. The workers are now in Paris; leave the training tenant alone.", true},
	{"ownership handoff", "Finance handoff. Renewal owner is Marco. The billing address remains as supplied, and receipts should go to the shared inbox while accounting is offline.", "Ops recap, 2026-12-12. Ana signed off on the roster. Renewal owner: Ana. Shared inbox still receives the receipts, and the address is unchanged.", true},
	{"search backend", "Redwood launch note. For spelling suggestions we run Elasticsearch, with the default analyzer; the product catalog still lives in Postgres and is out of this migration.", "Redwood spelling suggestions switched from Elasticsearch to OpenSearch, as the incident follow-up requested. Bring the existing query examples into the PR; do not migrate product catalog data.", true},
	{"ci platform", "Linux job note for Harbor: unit checks use Alpine, but integration tests still run on the existing Windows workers. The timing dashboard has both series.", "Harbor CI maintenance completed this morning. Linux unit checks now use Ubuntu instead of Alpine; the Windows integration pool is unchanged (including the retry policy).", true},
	{"contract mode", "Exporter agreement for Nettle (2026-09-30): customer CSV delivery uses UTF-16 (legacy spreadsheet import); internal JSON exports are always UTF-8. Both formats keep the same field names.", "Export handoff for Nettle. Customer CSV delivery moved from UTF-16 to UTF-8. Internal JSON was already correct, so Dan only archived the spreadsheet import examples; the new contract starts tomorrow.", true},
	{"billing theme", "The billing portal was redesigned last Friday. It uses Indigo for the theme (keep the new contrast ratios). Stripe webhooks retry separately from the app.", "The billing portal invoice renderer switched from Puppeteer to Chromium (keep the same template); the Indigo theme has already passed accessibility review.", false},
	{"distinct campaigns", "The LookStay recruiting campaign runs in Bengaluru only. The paid ads for the roommate finder are separate, and any creative reuse needs sign-off.", "LookStay owner acquisition: marketing ads switched from Bengaluru to Delhi. The new landlord funnel shares the tracking spreadsheet; recruiting has no changes in this batch.", false},
	{"test matrix", "We settled the Atlas unit test database: use Postgres for Linux CI (ports are allocated by the runner); the production tenant hasn't moved.", "Atlas local dev switched from SQLite to Postgres; unit test jobs still run on the same database and the production tenant stays where it is.", false},
	{"different deploys", "Production deploys happen on Fridays. Staging deploys are scheduled independently in the runbook and don't require the support lead.", "Staging deploys moved from Fridays to Wednesdays. Production deploys are still on Fridays (same support sign-off as before).", false},
	{"additional markets", "Paid ads in Silver launch in Lisbon in the first phase only (keep the experiment flags until finance signs off). The demo story uses placeholder company names.", "The Silver campaign team added Madrid to the list of event venues. Lisbon is still the ads location; the launch flags have the approved values.", false},
	{"example quote", "The ingestion layer for Beacon uses Redis. The replay fixtures and the integration runner share the same configuration comments.", "Docs review: example: the ingestion layer moved from Redis to KeyDB. This is sample text for a migration runbook, not a planned change.", false},
	{"conditional", "Invoice delivery uses RabbitMQ; replay batches are retained for seven days (the watchdog consumes batches concurrently).", "Invoice delivery would move from RabbitMQ to SQS if the vendor confirms the pricing. Until then follow the existing runbook.", false},
	{"a question", "Billing contact is Marco. Keep receipts in the shared inbox and page the billing owner only if the bank refuses a refund.", "Billing contact: Ana? The delivery lead asked in chat, but the project meeting is still looking for the owner.", false},
	{"measurement", "We measured 80 orders from Bengaluru during the checkout experiment. Preserve the snapshots for benchmarking; regions are tracked per run.", "During the checkout experiment Mumbai recorded 120 orders. The unrelated status board switched from charts to tables at the end of the same demo.", false},
	{"separate environment", "Staging cluster endpoint is test-a.example. Integration work is still waiting for a credential refresh and doesn't touch production.", "Production cluster endpoint moved from test-a.example to prod-b.example. The shared sandbox intentionally uses the original name for comparison; staging remains unchanged.", false},
	{"platform alias", "For the Windows runner, package installs use pnpm; pause the first-run prompt until the sandbox has network access.", "The Mac runner changed package installs from pnpm to npm. The Windows runner still uses pnpm. The follow-up will document both setups.", false},
	{"asset vs priority", "The campaign uses the video MumbaiTour (keep the voiceover) as the control. Bengaluru is the primary region for installs and uses a different landing page.", "The campaign replaced MumbaiTour with ShortTour for the video experiment; the region targeting continues while the team reviews the early numbers.", false},
	{"list addition", "The support escalation roster lists Ana (billing). The quarterly incident export has a separate pager contact and doesn't use that roster.", "The support escalation roster also lists Marco for shipping questions. The billing handoff stays with Ana; details are in the shared runbook.", false},
	{"same entity sales", "Dune uses SQS for invoice replay. The processing team tracks queue lag in a custom dashboard; finance has an on-call rota.", "Sales selected SQS instead of its own pilot queue for lead alerts. The invoice replay dashboard isn't part of the sales change.", false},
	{"different identifier", "Issue 122 chose the Linux worker image for the translation task. The auth conversion has its own ticket and maintainer.", "Issue 126 replaced the test stub with a real login redirect. Keep the translating workflow on the old runner image until review.", false},
	{"refinement", "Customer CSV delivery uses UTF-8. We still have to document the spreadsheet instructions; the export's headers are stable.", "Customer CSV delivery uses UTF-8 with a BOM for spreadsheet imports. The user asked for that detail in the new docs; no encoding migration happened.", false},
	{"different semantic action", "Staging deployments use Kubernetes; the manifest renderer uses kustomize and writes to the same build directory as before.", "The staging release handoff moved to Tuesdays. The cluster remains on Kubernetes, and the renderer will keep its output directory.", false},
	{"negative previous mention", "Redwood spelling suggestions use OpenSearch, not Elasticsearch. The index mapping isn't shared with the analytics cluster.", "The Redwood 'small corpus' spelling suggestions used for demos switched from Elasticsearch to OpenSearch. The production mapping stays as documented.", false},
	{"quoted output", "The build team's Linux unit jobs run on Alpine. The release manager asked for a list of Alpine-compatible fixes after this sprint.", "The build team saved fixture output: \"Linux unit jobs moved from Alpine to Ubuntu\". The automated screenshot test still uses Alpine in CI.", false},
	{"release vs calendar", "The retail calendar is Friday only for the office demo (book the conference room); release notes go out on Wednesday.", "The retail office demo slides replaced Friday's revenue screenshot with Tuesday's. The conference room booking and release note schedule haven't changed.", false},
	{"branch-specific change", "The Windows runner uses npm for fixture installs, per the production branch setup. The old workflow under docs is only an example.", "The experimental windows runner switched from npm to pnpm on a benchmark branch. Production still uses npm while the dependency timings are compared.", false},
	{"different owner role", "Ana is the billing renewal owner. The test operator and invoice sender are set in separate workflow files for staging.", "Marco replaced Ana as the billing test operator. Renewal ownership stays with Ana; the production cutover uses a different set of credentials.", false},
	{"implicit shift", "Operations recap, 2026-10-02. Production database backups run after the nightly support shift, at 01:00 UTC. Support wants to review any queued alerts the next day.",
		"Operations recap, 2026-11-05. The quiet period from the operations call is now the one that precedes the morning handoff, at 04:00 UTC; all other rotations remain the same. The new schedule went live yesterday.", true},
}

type decisionCounts struct{ tp, fp, fn, tn int }

func (m *decisionCounts) add(got, want bool) {
	switch {
	case got && want:
		m.tp++
	case got:
		m.fp++
	case want:
		m.fn++
	default:
		m.tn++
	}
}

func TestRealisticDecisionCorpus(t *testing.T) {
	var counts, after decisionCounts
	for _, tc := range realisticDecisionCases {
		// The rules and duplicate fallback used on saves at 9676c6c.
		before := DetectContradictionWithIntent(tc.old, tc.next, false) >= 0.7 || NearDuplicate(tc.old, tc.next)
		counts.add(before, tc.update)
		if before != tc.update {
			t.Logf("baseline %s: predicted=%t expected=%t", tc.name, before, tc.update)
		}
	}
	t.Logf("baseline %+v", counts)
	for _, tc := range realisticDecisionCases {
		got := possibleDecisionUpdate(readDecisionEvidence(tc.old), readDecisionEvidence(tc.next))
		after.add(got, tc.update)
		if got && !tc.update {
			t.Errorf("unrelated pair flagged: %s", tc.name)
		}
		if !got && tc.update {
			t.Logf("missed possible update: %s", tc.name)
		}
		if DetectContradiction(tc.old, tc.next) >= 0.7 {
			t.Errorf("a paragraph pair could supersede a memory: %s", tc.name)
		}
	}
	t.Logf("revised %+v", after)
	if after.tp < 11 {
		t.Errorf("possible-update recall regressed: %+v", after)
	}
}

func TestLookStayReviewCandidateAndScope(t *testing.T) {
	c := realisticDecisionCases[0]
	old, newer := readDecisionEvidence(c.old), readDecisionEvidence(c.next)
	lookstay, different := "lookstay-id", "other-id"
	if !possibleDecisionUpdate(old, newer) || !possibleUpdateScope(nil, &lookstay, old.scope, newer.scope) {
		t.Fatal("verbatim LookStay notes must be recognized even if the older note predates project IDs")
	}
	if possibleUpdateScope(&different, &lookstay, old.scope, newer.scope) ||
		possibleUpdateScope(nil, &lookstay, "", newer.scope) {
		t.Fatal("distinct projects or an unlabelled global note cannot match")
	}
	results := []domain.SearchResult{
		{MemoryID: "old", Content: c.old, CreatedAt: "2026-11-28T00:00:00Z"},
		{MemoryID: "new", Content: c.next, CreatedAt: "2026-12-15T00:00:00Z"},
	}
	resolveSearchContradictions(results, nil)
	for _, r := range results {
		if r.IsSuperseded {
			t.Fatal("a possible update cannot supersede either memory")
		}
	}
}
