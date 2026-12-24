// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api

import (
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
	preview := previewCodeowners("# code owners\n/docs/ @alice\nserver/internal/ bob@example.com\n*.go @alice\nprivate/ @unknown\n", "CODEOWNERS", project, ownerMap)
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
	preview := previewCodeowners("src/ @alice bob@example.com\n", ".github/CODEOWNERS", project, map[string][]uuid.UUID{
		"handle:alice": {alice}, "email:bob@example.com": {bob},
	})
	if len(preview.Mapped) != 0 || len(preview.Unsupported) != 1 || preview.Unsupported[0].Reason != "one path prefix can have only one owner" {
		t.Fatalf("multiple-owner preview = %+v", preview)
	}
}
