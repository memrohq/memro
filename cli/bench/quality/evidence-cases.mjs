// Copyright 2027 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Each scenario is its own search corpus. Numbers after each question
// identify the required source notes, starting at 1. [note, line] labels a span.
// These are authored development examples, not held-out user traffic.
const stories = [
  ["refunds", [
    "api/refund.ts calls submitCredit in ledger.ts",
    "tests/refund.test.ts verifies duplicate credit rejection.",
    "tests/refund-preview.test.ts verifies the formatted amount only.",
    "ADR-14 chose a request nonce because a retry can credit the balance twice.",
    "Never issue a credit before persisting the nonce.",
  ], [
    ["Which module calls submitCredit?", 1],
    ["Which refund test catches duplicate credits?", 2],
    ["Why is a nonce required on retry?", 4],
    ["What must never happen before persisting the nonce?", 5],
    ["Changing ledger.ts, find the refund caller, duplicate test and retry decision.", 1, 2, 4],
  ]],
  ["archive", [
    "Export bundles now use tar because zip lost executable permissions.",
    "CLI archive.ts imports bundle from pack.ts",
    "archive-mode.test.ts verifies permissions after unpack.",
    "archive-name.test.ts verifies Unicode download names.",
    "Previous decision ADR-3 chose zip for browser compatibility.",
  ], [
    ["Which archive format preserves executable permissions?", 1],
    ["Which archive module imports pack.ts?", 2],
    ["Which test checks permissions after unpack?", 3],
    ["Which archive test covers Unicode names?", 4],
    ["Why did we move away from zip and why did we originally choose it?", 1, 5],
  ]],
  ["handoff", [
    "Claude reported the worker queue was drained at 09:00.",
    "Codex reported three pending worker jobs at 09:03.",
    "Never stop the worker until queue depth is confirmed zero.",
    "worker-status.test.js checks the queue depth probe.",
    "The dashboard cache can lag by five minutes.",
  ], [
    ["Which worker handoffs disagree?", 1, 2],
    ["What did Codex report at 09:03?", 2],
    ["What must be checked before stopping a worker?", 3],
    ["Which test verifies queue depth?", 4],
    ["Which two worker reports conflict and which stop restriction applies?", 1, 2, 3],
  ]],
  ["login", [
    "web/login.ts calls verifyPassword from auth.ts",
    "tests/login.test.ts rejects expired passwords.",
    "tests/login-layout.test.ts checks form alignment.",
    "ADR-7 requires a second factor for staff because passwords can be reused.",
    "Do not log password inputs even during debugging.",
  ], [
    ["Which login page calls verifyPassword?", 1],
    ["Which login test rejects expired passwords?", 2],
    ["What is forbidden in password debugging?", 5],
    ["Why must staff provide a second factor?", 4],
    ["Changing auth.ts, which login caller and expired password regression test matter?", 1, 2],
  ]],
  ["calendar", [
    "scheduler.py imports timezone rules from calendar_rules.py",
    "tests/test_gap.py verifies the skipped spring hour.",
    "tests/test_fold.py verifies the repeated autumn hour.",
    "Decision ADR-29 stores UTC because local timestamps can repeat.",
    "Never infer a timezone from the browser locale.",
  ], [
    ["What imports calendar_rules.py?", 1],
    ["Which test checks the skipped spring hour?", 2],
    ["Which two tests cover spring and autumn clock changes?", 2, 3],
    ["Why store UTC and what must never determine timezone?", 4, 5],
    ["What timezone inference is forbidden?", 5],
  ]],
  ["cache", [
    "The catalog cache uses a tenant prefix.",
    "product.go calls cacheKey from keys.go",
    "keys_test.go verifies different tenants cannot share cached prices.",
    "ADR-51 introduced prefixes because two shops reused the same product ID.",
    "Never cache a price without currency.",
  ], [
    ["What namespace separates catalog cache entries?", 1],
    ["Which file calls cacheKey?", 2],
    ["Which test covers tenant price separation?", 3],
    ["Why were prefixes introduced?", 4],
    ["Changing keys.go, find the caller, tenant regression test and original decision.", 2, 3, 4],
  ]],
  ["uploads", [
    "Upload checklist\n" + "Read the deployment guide.\n".repeat(14) +
      "Never publish an upload before the malware scan.\n" + "Read the deployment guide.\n".repeat(12).trimEnd(),
    "publish.ts depends on scan.ts",
    "scan.test.ts checks quarantined uploads.",
    "scan-ui.test.ts checks progress text.",
    "The upload button uses a spinner.",
  ], [
    ["What must never happen before the upload scan?", [1, 16]],
    ["Which file depends on scan.ts?", 2],
    ["Which test covers quarantined uploads?", 3],
    ["Which test checks progress text?", 4],
    ["Changing scan.ts, find the dependent file and quarantine regression test.", 2, 3],
  ]],
  ["devices", [
    "Pairing invitations expire after ten minutes.",
    "A revoked device must never renew a session.",
    "device.go calls verifyPeer in pairing.go",
    "pairing_test.go covers expired invitations.",
    "revocation_test.go covers renewal after device revocation.",
  ], [
    ["How long do pairing invitations last?", 1],
    ["Which operation must a revoked device never perform?", 2],
    ["Which test exercises expired invitations?", 4],
    ["Which tests cover invitation expiry and revoked device renewal?", 4, 5],
    ["Changing pairing.go, what caller and expired invitation test apply?", 3, 4],
  ]],
  ["schema", [
    "Migration 0042 adds a nullable invoice currency column.",
    "Migration 0043 backfills invoice currency from the order.",
    "Do not enforce the invoice currency constraint until the backfill completes.",
    "currency_test.go checks legacy invoices without currency.",
    "Invoice XML exports omit a missing currency.",
  ], [
    ["What does migration 0042 add?", 1],
    ["Which migration backfills invoice currency?", 2],
    ["When is an invoice currency constraint forbidden?", 3],
    ["Which test covers legacy invoices?", 4],
    ["Which migrations and restriction govern enforcing invoice currency?", 1, 2, 3],
  ]],
  ["inventory", [
    "inventory.rs uses reserve from stock.rs",
    "stock_test.rs checks simultaneous reservations.",
    "stock_display_test.rs checks availability badges.",
    "ADR-12 chose row locks because two concurrent reservations oversold the last unit.",
    "Never reserve stock after an order has expired.",
  ], [
    ["Who uses reserve from stock.rs?", 1],
    ["Which stock regression test checks simultaneous reservations?", 2],
    ["What prevented overselling the last unit?", 4],
    ["When must we never reserve stock?", 5],
    ["Changing stock.rs, find the caller, concurrent reservation test and locking decision.", 1, 2, 4],
  ]],
  ["delivery", [
    "Claude reported the shipment was accepted by the carrier.",
    "Codex reported carrier rejection for the same shipment.",
    "The carrier receipt is authoritative for shipment acceptance.",
    "Do not refund shipping without a carrier receipt.",
    "carrier.test.js verifies delayed receipts.",
  ], [
    ["Which shipment reports conflict?", 1, 2],
    ["What did Claude report about the carrier?", 1],
    ["What establishes shipment acceptance?", 3],
    ["When is a shipping refund forbidden?", 4],
    ["Which test covers delayed carrier receipts?", 5],
  ]],
  ["storage", [
    "Current decision ADR-66 uses PostgreSQL for session storage.",
    "Audit history records that Redis was retired after eviction lost sessions.",
    "sessions.go imports transaction helpers from postgres.go",
    "sessions_test.go checks rollback after a failed insert.",
    "Never put session credentials in query parameters.",
  ], [
    ["Which database is the current session storage decision?", 1],
    ["Why was Redis retired?", 2],
    ["Which session module imports postgres.go?", 3],
    ["Which test checks transaction rollback?", 4],
    ["What storage decision replaced Redis and why?", 1, 2],
  ]],
  ["reports", [
    "reports.py imports render from pdf.py",
    "tests/test_pdf.py verifies embedded fonts.",
    "tests/test_pdf_size.py checks page dimensions.",
    "ADR-98 embeds fonts because offline readers cannot fetch them.",
    "Never substitute a missing currency symbol with a question mark.",
  ], [
    ["Which module imports render from pdf.py?", 1],
    ["What PDF regression test checks embedded fonts?", 2],
    ["Which test verifies page dimensions?", 3],
    ["Why are fonts embedded for offline readers?", 4],
    ["Changing pdf.py, find the caller and both font and dimension tests.", 1, 2, 3],
  ]],
  ["build", [
    "The Linux release uses the arm64 target.",
    "build.sh calls stageArtifacts in stage.sh",
    "release.test.js validates the packaged architecture.",
    "Do not publish unsigned release artifacts.",
    "ADR-8 chose reproducible builds to compare checksums across builders.",
  ], [
    ["Which Linux release architecture is configured?", 1],
    ["What calls stageArtifacts?", 2],
    ["Which test verifies the packaged architecture?", 3],
    ["What must never be published during release?", 4],
    ["Why did we choose reproducible builds?", 5],
  ]],
  ["checkout", [
    "web/checkout.ts calls chargeCard in web/payment.ts",
    "admin/checkout.ts calls previewCard in admin/payment.ts",
    "web/checkout.test.ts verifies a declined card.",
    "admin/checkout.test.ts verifies the card preview.",
    "Never charge a real card in the admin preview.",
  ], [
    ["Which checkout file calls chargeCard in web/payment.ts?", 1],
    ["Which checkout calls previewCard?", 2],
    ["Which checkout test validates a declined card?", 3],
    ["Which test covers admin preview and what action is forbidden?", 4, 5],
    ["Changing web/payment.ts, find the checkout caller and declined card test.", 1, 3],
  ]],
  ["alerts", [
    "Claude reported the alert queue was empty at noon.",
    "Codex reported one unsent alert at noon.",
    "The alert audit ledger records confirmed dispatch.",
    "alert_test.go checks resend after timeout.",
    "Never replay an alert with a confirmed dispatch receipt.",
  ], [
    ["Which noon alert handoffs disagree?", 1, 2],
    ["How many unsent alerts did Codex report?", 2],
    ["Where is confirmed dispatch recorded?", 3],
    ["Which test verifies alert resend after timeout?", 4],
    ["Which dispatch evidence and restriction apply before alert replay?", 3, 5],
  ]],
  ["search", [
    "search.ts uses normalize in tokenizer.ts",
    "tokenizer.test.ts preserves dotted names.",
    "search.test.ts checks ranking of exact file paths.",
    "ADR-91 retains punctuation because stripping dots confused namespaces.",
    "Do not lowercase case-sensitive identifiers.",
  ], [
    ["Which file uses normalize in tokenizer.ts?", 1],
    ["Which test preserves dotted names?", 2],
    ["Which test covers exact file path ranking?", 3],
    ["Why keep punctuation in namespaces?", 4],
    ["Changing tokenizer.ts, identify the caller, dotted name test and punctuation decision.", 1, 2, 4],
  ]],
  ["backup", [
    "Restore checklist\n" + "Check the restore log.\n".repeat(26) + "Verify the snapshot checksum before recovery.",
    "restore.go calls validateSnapshot from snapshot.go",
    "snapshot_test.go rejects partial backups.",
    "ADR-23 keeps a previous backup because an interrupted restore can corrupt the target.",
    "A recovery dry run leaves the database untouched.",
  ], [
    ["What must be checked before snapshot recovery?", [1, 28]],
    ["Which file calls validateSnapshot?", 2],
    ["Which test rejects partial backups?", 3],
    ["Why keep the previous backup?", 4],
    ["Changing snapshot.go, which caller and partial backup test apply?", 2, 3],
  ]],
  ["privacy", [
    "analytics.ts imports sanitize from redact.ts",
    "redact.test.ts checks removal of customer email addresses.",
    "redact-path.test.ts checks preservation of file paths.",
    "ADR-18 limits analytics because customer email is private.",
    "Never include raw customer email in analytics events.",
  ], [
    ["Which analytics module imports sanitize?", 1],
    ["Which test verifies removal of customer email?", 2],
    ["Which test preserves file paths?", 3],
    ["Why is analytics limited and what must never be included?", 4, 5],
    ["Changing redact.ts, find the caller and both email and file path tests.", 1, 2, 3],
  ]],
];

export function codingStories() {
  return stories.flatMap(([name, facts, questions]) => {
    const scope = { project_id: name, repo: "cases/" + name, revision: "rev1" };
    const rows = facts.map((content, i) => ({ ...scope, id: name + "-" + i, content,
      created_at: "2026-12-01T00:00:00Z" }));
    const items = [
      { ...rows[0], id: "foreign", project_id: "other" },
      { ...rows[0], id: "expired", valid_until: "2026-12-10T00:00:00Z" },
      ...rows,
    ];
    return questions.map(([query, ...expected], i) => ({
      name: name + "/" + (i + 1), query, items, project: name,
      gold: expected.map(label => {
        const [number, start] = Array.isArray(label) ? label : [label, 1];
        const { content, id } = rows[number - 1];
        return { ...scope, id, start, text: content.split("\n")[start - 1] };
      }),
    }));
  });
}
