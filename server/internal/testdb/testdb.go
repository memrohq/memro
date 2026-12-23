// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Package testdb gives each integration test binary a fresh Postgres database.
// Call os.Exit(testdb.Run(m, "package")) from TestMain and Pool(t) in fixtures.
package testdb

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/memrohq/memro/server/internal/db"
	"github.com/memrohq/memro/server/migrations"
)

const urlEnv = "MEMRO_TEST_DATABASE_URL"

// Each Go package runs in its own process. Only TestMain writes this pointer,
// before starting any tests. Tests borrow the pool and must not close it.
var pool *pgxpool.Pool

func Pool(t testing.TB) *pgxpool.Pool {
	t.Helper()
	if os.Getenv(urlEnv) == "" {
		if os.Getenv("MEMRO_REQUIRE_DB_TESTS") != "" {
			t.Fatal("MEMRO_REQUIRE_DB_TESTS is set but MEMRO_TEST_DATABASE_URL is empty")
		}
		t.Skip("MEMRO_TEST_DATABASE_URL not set")
	}
	if pool == nil {
		t.Fatal("missing testdb.Run in TestMain")
	}
	return pool
}

// Run returns the test exit code after cleanup, including on a failed test
// run or migration. The configured database is used only for administration.
func Run(m *testing.M, pkg string) int {
	base := os.Getenv(urlEnv)
	if base == "" {
		return m.Run()
	}
	return run(base, pkg, m.Run)
}

func run(base, pkg string, tests func() int) (code int) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	name := "memro_test_" + pkg + "_" + uuid.NewString()
	dsn, err := databaseURL(base, name)
	if err != nil {
		fmt.Fprintln(os.Stderr, "testdb:", err)
		return 1
	}
	admin, err := pgxpool.New(ctx, base)
	if err != nil {
		fmt.Fprintln(os.Stderr, "testdb: open admin pool:", err)
		return 1
	}
	defer admin.Close()
	ident := pgx.Identifier{name}.Sanitize()
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+ident+" TEMPLATE template0"); err != nil {
		fmt.Fprintln(os.Stderr, "testdb: create database (requires CREATEDB):", err)
		return 1
	}
	defer func() {
		// The setup deadline may have expired while tests ran. Only drop
		// the database whose CREATE succeeded in this process.
		cleanup, stop := context.WithTimeout(context.Background(), 2*time.Minute)
		defer stop()
		if _, err := admin.Exec(cleanup, "DROP DATABASE "+ident+" WITH (FORCE)"); err != nil {
			fmt.Fprintln(os.Stderr, "testdb: drop", name, err)
			code = 1
		}
	}()

	p, err := db.Open(ctx, dsn, 10, 1)
	if err != nil {
		fmt.Fprintln(os.Stderr, "testdb: open package database:", err)
		return 1
	}
	defer p.Close()
	if err := db.Migrate(ctx, p, migrations.FS); err != nil {
		fmt.Fprintln(os.Stderr, "testdb: migrate:", err)
		return 1
	}
	// Fixtures opening an independent connection must see the same database.
	if err := os.Setenv(urlEnv, dsn); err != nil {
		fmt.Fprintln(os.Stderr, "testdb: set package URL:", err)
		return 1
	}
	defer os.Setenv(urlEnv, base)
	pool = p
	defer func() { pool = nil }()
	return tests()
}

// Keep connection options (including TLS and socket settings) intact.
// Validate pgx's effective database before issuing any migration SQL.
func databaseURL(base, name string) (string, error) {
	var dsn string
	if strings.HasPrefix(base, "postgres://") || strings.HasPrefix(base, "postgresql://") {
		u, err := url.Parse(base)
		if err != nil {
			return "", fmt.Errorf("invalid %s", urlEnv)
		}
		u.Path, u.RawPath = "/"+name, ""
		q := u.Query()
		q.Del("dbname")
		q.Del("database")
		u.RawQuery = q.Encode()
		dsn = u.String()
	} else {
		// pgx also accepts a libpq keyword/value connection string.
		dsn = base + " dbname=" + name
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil || cfg.ConnConfig.Database != name {
		return "", fmt.Errorf("cannot select isolated database using %s", urlEnv)
	}
	return dsn, nil
}
