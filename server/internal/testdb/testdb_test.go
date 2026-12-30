// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package testdb

import (
	"os"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestDatabaseURL(t *testing.T) {
	for _, base := range []string{
		"postgres://user:p%40ss@localhost:55432/parent?sslmode=disable&application_name=test",
		"postgresql://user@localhost:55432/parent?dbname=other&application_name=test",
		"host=localhost port=55432 user=user dbname=parent application_name=test",
	} {
		dsn, err := databaseURL(base, "memro_test_child")
		if err != nil {
			t.Fatal(err)
		}
		cfg, err := pgxpool.ParseConfig(dsn)
		if err != nil {
			t.Fatal(err)
		}
		c := cfg.ConnConfig
		if c.Database != "memro_test_child" || c.Port != 55432 || c.User != "user" || c.RuntimeParams["application_name"] != "test" {
			t.Fatal("package URL lost connection options or selected the wrong database")
		}
	}
}

// Exercise the same cleanup path as a package that fails an assertion.
func TestRunDropsDatabaseOnFailure(t *testing.T) {
	base := os.Getenv(urlEnv)
	if base == "" {
		if os.Getenv("MEMRO_REQUIRE_DB_TESTS") != "" {
			t.Fatal("MEMRO_TEST_DATABASE_URL is required")
		}
		t.Skip("MEMRO_TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	admin, err := pgxpool.New(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	var parent, child string
	if err := admin.QueryRow(ctx, "SELECT current_database()").Scan(&parent); err != nil {
		t.Fatal(err)
	}
	code := run(base, "testdb", func() int {
		p := Pool(t)
		var migrated bool
		if err := p.QueryRow(ctx, "SELECT current_database(), EXISTS (SELECT FROM schema_migrations)").Scan(&child, &migrated); err != nil {
			t.Fatal(err)
		}
		if child == parent || !strings.HasPrefix(child, "memro_test_testdb_") || !migrated || Pool(t) != p {
			t.Fatalf("expected one migrated package database, got %q", child)
		}
		cfg, err := pgxpool.ParseConfig(os.Getenv(urlEnv))
		if err != nil || cfg.ConnConfig.Database != child {
			t.Fatal("independent connections would not use the package database")
		}
		return 17
	})
	if code != 17 || os.Getenv(urlEnv) != base {
		t.Fatalf("test exit code or environment lost, got exit code %d", code)
	}
	var exists bool
	if err := admin.QueryRow(ctx, "SELECT EXISTS (SELECT FROM pg_database WHERE datname = $1)", child).Scan(&exists); err != nil {
		t.Fatal(err)
	}
	if exists {
		t.Fatalf("temporary database %q leaked", child)
	}
}
