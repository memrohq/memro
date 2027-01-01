// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package db

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
)

// InsertMemoryRows uses bounded multi-row INSERTs because PostgreSQL does
// not support COPY FROM on an RLS-protected table. The caller owns the
// transaction so later chunks and connector metadata commit atomically.
func InsertMemoryRows(ctx context.Context, tx pgx.Tx, columns []string, count int, values func(int) []any) error {
	names := make([]string, len(columns))
	for i, c := range columns {
		names[i] = pgx.Identifier{c}.Sanitize()
	}
	prefix := "INSERT INTO memories (" + strings.Join(names, ",") + ") VALUES "
	// At most 14,000 parameters for the 28-column memory writer.
	for start := 0; start < count; start += 500 {
		var sql strings.Builder
		sql.WriteString(prefix)
		end := min(start+500, count)
		args := make([]any, 0, (end-start)*len(columns))
		for i := start; i < end; i++ {
			row := values(i)
			if len(row) != len(columns) {
				return fmt.Errorf("memory row %d: got %d values for %d columns", i, len(row), len(columns))
			}
			if i != start {
				sql.WriteByte(',')
			}
			sql.WriteByte('(')
			for j, v := range row {
				if j != 0 {
					sql.WriteByte(',')
				}
				args = append(args, v)
				fmt.Fprintf(&sql, "$%d", len(args))
			}
			sql.WriteByte(')')
		}
		if _, err := tx.Exec(ctx, sql.String(), args...); err != nil {
			return err
		}
	}
	return nil
}
