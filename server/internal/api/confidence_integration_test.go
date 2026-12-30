// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"encoding/json"
	"github.com/memrohq/memro/server/internal/domain"
	"testing"
)

func TestRecallEvidence(t *testing.T) {
	e := setup(t)
	p := e.person("")
	key := e.personalKey(p)
	h := map[string]string{"Authorization": "Bearer " + key}
	code, b := e.do(nil, "", "POST", "/memory", j(map[string]any{"content": "Quartz uses Redis", "memory_type": "semantic", "metadata": map[string]string{"evidence": "tests_passed", "author_type": "user"}}), h)
	e.must(200, code, b, "save agent")
	e.keySave(p.session, "Quartz uses MySQL", "", "semantic")
	for _, limit := range []string{"1", "2"} {
		b = e.keyGet(key, "/search?query=Quartz&mode=keyword&limit="+limit)
		var res domain.SearchResponse
		if err := json.Unmarshal(b, &res); err != nil {
			t.Fatal(err)
		}
		if len(res.Results) == 0 || res.Results[0].Evidence != "person" || (limit == "2" && (len(res.Results) != 2 || res.Results[1].Evidence != "unverified")) {
			t.Fatalf("evidence: %s", b)
		}
	}
	code, b = e.do(nil, "", "POST", "/memory", j(map[string]string{"content": "All tests passed", "test_task_id": "missing"}), h)
	e.must(404, code, b, "missing verification")
}
