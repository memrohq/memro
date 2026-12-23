// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package connectors

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"

	"github.com/memrohq/memro/server/extension"
	"github.com/memrohq/memro/server/internal/connectors/dce"
)

// Return a failure inside the fourth item's transaction, after three writes
// are durable. No failpoint or test-only branch is needed in the sync engine.
type interruptedWrite struct{ extension.PerAgentCap }

func (interruptedWrite) AllowMemoryWrite(_ context.Context, _ uuid.UUID, _ string, current, _ int) error {
	if current == 3 {
		return context.Canceled
	}
	return nil
}

// Each manifest keeps its original request, mapping and pagination style.
// Shrink page sizes to exercise a restart without populating millions of rows.
func TestCatalogPageRecovery(t *testing.T) {
	m := failureManager(t, http.NotFoundHandler())
	for _, p := range m.catalog {
		t.Run(p.man.Metadata.Name, func(t *testing.T) {
			ctx := t.Context()
			c := testConnection(t, m, p.info(), "test", "42")
			op := p.man.Spec.Operations[0]
			pg := &op.Pagination
			if pg.Type == "offset" || pg.Type == "page" {
				pg.Limit = 2
			}
			p.man.Spec.Operations = []dce.OperationSpec{op}
			paged := pg.Type != "" && pg.Type != "none"
			var first, second atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				q := r.URL.Query()
				raw, _ := io.ReadAll(r.Body)
				page := 0
				switch pg.Type {
				case "cursor":
					v := q.Get(pg.CursorParam)
					if pg.CursorParam == "" && strings.Contains(string(raw), `"cursor":"next"`) {
						v = "next"
					}
					if v == "next" || v == "2" {
						page = 1
					} else if v != "" {
						page = 2
					}
				case "nextURL", "linkHeader":
					if q.Get("test_page") == "2" {
						page = 1
					}
				case "page":
					page, _ = strconv.Atoi(q.Get(pg.PageParam))
					if !pg.ZeroBased {
						page--
					}
				case "offset":
					n, _ := strconv.Atoi(q.Get(pg.OffsetParam))
					if pg.OffsetParam == "-" {
						var b struct{ Offset int }
						_ = json.Unmarshal(raw, &b)
						n = b.Offset
					}
					page = n / 2
				case "", "none":
				default:
					t.Errorf("unhandled pagination %s", pg.Type)
				}
				if page == 0 {
					first.Add(1)
				} else if page == 1 {
					second.Add(1)
				}
				size := 2
				if !paged {
					size = 4
				}
				rows := []any{}
				for n := page*size + 1; n <= min((page+1)*size, 4); n++ {
					id := strconv.Itoa(n)
					row := map[string]any{"id": id, "_id": id, "key": id, "uid": id, "issueId": id, "idReadable": id, "user_book_id": id, "gid": id, "deploy": map[string]any{"id": id}, "name": "item " + id, "title": "item " + id, "text": "body " + id, "content": "body " + id}
					for _, k := range []string{"fields", "attributes", "data", "properties"} {
						row[k] = map[string]any{"title": "item " + id, "firstname": "job " + id}
					}
					for _, k := range []string{"display_name", "summary", "subject", "message", "status", "priority", "severity", "description"} {
						row[k] = "item " + id
					}
					if pg.CursorPath == "-1.cursor" && page == 0 {
						row["cursor"] = "next"
					}
					rows = append(rows, row)
				}
				var data any = rows
				if op.Response.ItemsPath != "$" {
					root := map[string]any{}
					setField(root, op.Response.ItemsPath, rows)
					if page == 0 && pg.CursorPath != "" {
						next := "next"
						if pg.Type == "nextURL" {
							next = "?test_page=2"
						}
						setField(root, pg.CursorPath, next)
					}
					data = root
				}
				if page == 0 && pg.Type == "linkHeader" {
					w.Header().Set("Link", `<?test_page=2>; rel="next"`)
				}
				_ = json.NewEncoder(w).Encode(data)
			}))
			defer srv.Close()
			target, err := url.Parse(srv.URL)
			check(t, err)
			client := &http.Client{Transport: fakeTransport{target, srv.Client().Transport}}
			p.rt = dce.NewRuntimeWithOptions(client, nil, dce.Options{AllowPrivateIPs: true, QueueRetries: true})
			m.deps.Quota = interruptedWrite{}
			if err := p.sync(ctx, c, "42"); !errors.Is(err, context.Canceled) {
				l, _ := m.List(ctx, c.AgentID)
				t.Fatalf("expected interrupted fourth write, got %v, pages %d/%d, %s", err, first.Load(), second.Load(), mustJSON(l))
			}
			src, err := m.source(ctx, c.ID, "42")
			check(t, err)
			var before syncState
			if src.cursor != "" {
				check(t, json.Unmarshal([]byte(src.cursor), &before))
			}
			if (before.Cursor != "") != paged || before.Checkpoint != "" || src.LastSyncedAt != nil {
				t.Fatalf("incorrect checkpoint after crash: %+v", before)
			}
			m.deps.Quota = extension.PerAgentCap{}
			check(t, p.sync(ctx, c, "42"))
			if paged && (first.Load() != 1 || second.Load() != 2) {
				t.Fatalf("page counts %d, %d", first.Load(), second.Load())
			}
			list, err := m.List(ctx, c.AgentID)
			check(t, err)
			if len(list) != 1 || list[0].ItemsSyncedLastRun != 4 || list[0].ItemsSyncedTotal != 4 || list[0].Memories != 4 || list[0].LastSyncedAt == nil {
				t.Fatalf("expected four unique items and memories, got %s", mustJSON(list))
			}
		})
	}
}

// Set a response path including the single board array in monday.com.
func setField(root map[string]any, path string, value any) {
	parts := strings.Split(path, ".")
	for i := 0; i < len(parts)-1; i++ {
		key := parts[i]
		if parts[i+1] == "0" {
			if root[key] == nil {
				root[key] = []any{map[string]any{}}
			}
			root = root[key].([]any)[0].(map[string]any)
			i++
			continue
		}
		if root[key] == nil {
			root[key] = map[string]any{}
		}
		root = root[key].(map[string]any)
	}
	root[parts[len(parts)-1]] = value
}
