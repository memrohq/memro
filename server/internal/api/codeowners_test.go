// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/memrohq/memro/server/internal/store"
)

func TestPreviewCodeownersImportsLiteralPrefixesAndReportsUnsupported(t *testing.T) {
	alice := uuid.MustParse("00000000-0000-0000-0000-000000000001")
	bob := uuid.MustParse("00000000-0000-0000-0000-000000000002")
	project := store.CoordinationProject{CanonicalRepo: "https://github.com/acme/memro.git"}
	ownerMap := map[string][]uuid.UUID{
		"handle:alice":          {alice},
		"email:bob@example.com": {bob},
	}
	preview := previewCodeowners("# code owners\n/docs/ @alice\n/server/internal/ bob@example.com\n*.go @alice\n/private/ @unknown\n", "CODEOWNERS", project, ownerMap)
	if len(preview.Mapped) != 2 {
		t.Fatalf("mapped rules = %+v", preview.Mapped)
	}
	if preview.Mapped[0].PathPrefix != "docs" || preview.Mapped[0].OwnerUserID != alice || preview.Mapped[1].PathPrefix != "server/internal" || preview.Mapped[1].OwnerUserID != bob {
		t.Fatalf("mapped rules = %+v", preview.Mapped)
	}
	if len(preview.Unsupported) != 1 || preview.Unsupported[0].Pattern != "*.go" {
		t.Fatalf("unsupported rules = %+v", preview.Unsupported)
	}
	if len(preview.Unmapped) != 1 || preview.Unmapped[0].Owner != "@unknown" {
		t.Fatalf("unmapped owners = %+v", preview.Unmapped)
	}
}

func TestPreviewCodeownersDoesNotChooseBetweenMultipleOwners(t *testing.T) {
	alice := uuid.MustParse("00000000-0000-0000-0000-000000000001")
	bob := uuid.MustParse("00000000-0000-0000-0000-000000000002")
	project := store.CoordinationProject{CanonicalRepo: "https://github.com/acme/memro.git"}
	preview := previewCodeowners("/src/ @alice bob@example.com\n", ".github/CODEOWNERS", project, map[string][]uuid.UUID{
		"handle:alice": {alice}, "email:bob@example.com": {bob},
	})
	if len(preview.Mapped) != 0 || len(preview.Unsupported) != 1 || preview.Unsupported[0].Reason != "one path prefix can have only one owner" {
		t.Fatalf("multiple-owner preview = %+v", preview)
	}
}

func TestPreviewCodeownersReportsUnanchoredPatterns(t *testing.T) {
	alice := uuid.MustParse("00000000-0000-0000-0000-000000000001")
	project := store.CoordinationProject{CanonicalRepo: "https://github.com/acme/memro.git"}
	preview := previewCodeowners("docs/ @alice\nMakefile @alice\n/docs/ @alice\n", "CODEOWNERS", project, map[string][]uuid.UUID{"handle:alice": {alice}})
	if len(preview.Mapped) != 1 || preview.Mapped[0].PathPrefix != "docs" {
		t.Fatalf("anchored rule mapping = %+v", preview.Mapped)
	}
	if len(preview.Unsupported) != 2 || preview.Unsupported[0].Pattern != "docs/" || preview.Unsupported[1].Pattern != "Makefile" {
		t.Fatalf("unanchored rules = %+v", preview.Unsupported)
	}
}

func TestPreviewCodeownersReportsEarlierNarrowRuleShadowedByLaterBroadRule(t *testing.T) {
	alice := uuid.MustParse("00000000-0000-0000-0000-000000000001")
	bob := uuid.MustParse("00000000-0000-0000-0000-000000000002")
	project := store.CoordinationProject{CanonicalRepo: "https://github.com/acme/memro.git"}
	owners := map[string][]uuid.UUID{"handle:alice": {alice}, "handle:bob": {bob}}
	preview := previewCodeowners("/docs/private/ @alice\n/docs/ @bob\n", "CODEOWNERS", project, owners)
	if len(preview.Mapped) != 1 || preview.Mapped[0].PathPrefix != "docs" || preview.Mapped[0].OwnerUserID != bob {
		t.Fatalf("shadowed rule mapping = %+v", preview.Mapped)
	}
	if len(preview.Unsupported) != 1 || preview.Unsupported[0].Line != 1 || !strings.Contains(preview.Unsupported[0].Reason, "shadowed by later broader rule") {
		t.Fatalf("shadowed rule report = %+v", preview.Unsupported)
	}

	preview = previewCodeowners("/docs/ @bob\n/docs/private/ @alice\n", "CODEOWNERS", project, owners)
	if len(preview.Mapped) != 2 || len(preview.Unsupported) != 0 {
		t.Fatalf("later narrow rule should preserve both prefixes: %+v", preview)
	}
}
