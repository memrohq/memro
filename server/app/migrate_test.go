// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package app

import (
	"context"
	"net/url"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/memrohq/memro/server/config"
	"github.com/memrohq/memro/server/internal/db"
)

// A server role that row-level security applies to cannot change the schema,
// so MIGRATE_DATABASE_URL lets the schema owner run the migrations (#513).
func TestMigrateAsOwnerWhileServingAsLimitedRole(t *testing.T) {
	base := os.Getenv("MEMRO_TEST_DATABASE_URL")
	if base == "" {
		t.Skip("MEMRO_TEST_DATABASE_URL not set")
	}
	// The test swaps the database and user in the URL; a keyword string such
	// as "host=... dbname=..." has no URL form to edit.
	if !strings.HasPrefix(base, "postgres://") && !strings.HasPrefix(base, "postgresql://") {
		t.Skip("needs a postgres:// URL in MEMRO_TEST_DATABASE_URL")
	}
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	// Registered first, so it closes after the cleanups below have used it.
	t.Cleanup(admin.Close)
	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	role, password := "memro_app_"+suffix, "pw"+suffix
	exec := func(sql string) {
		t.Helper()
		if _, err := admin.Exec(ctx, sql); err != nil {
			t.Fatal(sql, err)
		}
	}
	exec("CREATE ROLE " + role + " LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '" + password + "'")
	t.Cleanup(func() {
		if _, err := admin.Exec(context.Background(), "DROP ROLE IF EXISTS "+role); err != nil {
			t.Error("drop role:", err)
		}
	})

	dsn := func(dbname, user, pass string) string {
		u, err := url.Parse(base)
		if err != nil {
			t.Fatal(err)
		}
		u.Path = "/" + dbname
		// A dbname in the query would win over the path and point at the wrong database.
		q := u.Query()
		q.Del("dbname")
		q.Del("database")
		u.RawQuery = q.Encode()
		if user != "" {
			u.User = url.UserPassword(user, pass)
		}
		return u.String()
	}
	fresh := func() string {
		name := "memro_migrate_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
		exec("CREATE DATABASE " + pgx.Identifier{name}.Sanitize() + " TEMPLATE template0")
		exec("GRANT CONNECT ON DATABASE " + pgx.Identifier{name}.Sanitize() + " TO " + role)
		t.Cleanup(func() {
			if _, err := admin.Exec(context.Background(), "DROP DATABASE IF EXISTS "+pgx.Identifier{name}.Sanitize()+" WITH (FORCE)"); err != nil {
				t.Error("drop database:", err)
			}
		})
		return name
	}
	limited := func(name string) *pgxpool.Pool {
		p, err := db.Open(ctx, dsn(name, role, password), 2, 0)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(p.Close)
		return p
	}

	// Without an owner URL the limited role cannot create the schema.
	plain := fresh()
	if err := migrate(ctx, config.Config{}, limited(plain)); err == nil {
		t.Fatal("a limited role ran the migrations itself; the test needs a role without CREATE")
	}

	// With MIGRATE_DATABASE_URL the owner migrates and the limited pool is untouched.
	owned := fresh()
	if err := migrate(ctx, config.Config{MigrateDatabaseURL: dsn(owned, "", "")}, limited(owned)); err != nil {
		t.Fatalf("migrate as owner: %v", err)
	}
	var tables int
	owner, err := pgxpool.New(ctx, dsn(owned, "", ""))
	if err != nil {
		t.Fatal(err)
	}
	defer owner.Close()
	if err := owner.QueryRow(ctx, "SELECT count(*) FROM information_schema.tables WHERE table_name = 'memories'").Scan(&tables); err != nil || tables != 1 {
		t.Fatalf("memories table after owner migration: %d, %v", tables, err)
	}
	// The runtime role reads the owner's schema once granted, as a deployment does.
	if _, err := owner.Exec(ctx, "GRANT USAGE ON SCHEMA public TO "+role+"; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "+role); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := limited(owned).QueryRow(ctx, "SELECT count(*) FROM memories").Scan(&n); err != nil {
		t.Fatalf("limited role reading memories: %v", err)
	}
}
