// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package connectors

import (
	"os"
	"testing"

	"github.com/memrohq/memro/server/internal/testdb"
)

func TestMain(m *testing.M) {
	os.Exit(testdb.Run(m, "connectors"))
}
