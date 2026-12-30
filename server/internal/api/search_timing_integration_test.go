// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

package api_test

import (
	"net/http"
	"regexp"
	"testing"
)

// #492: /search says how long each stage took, so a slow recall can be traced.
func TestSearchServerTiming(t *testing.T) {
	e := setup(t)
	owner := e.person("")
	key := e.personalKey(owner)
	e.keySave(key, "The staging cluster runs on Kubernetes.", "", "semantic")
	req, _ := http.NewRequest("GET", e.srv.URL+"/search?query=kubernetes+staging&mode=keyword", nil)
	req.Header.Set("Authorization", "Bearer "+key)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	got := res.Header.Get("Server-Timing")
	if res.StatusCode != 200 || !regexp.MustCompile(`(^|, )keyword;dur=[\d.]+, load;dur=[\d.]+, search;dur=[\d.]+$`).MatchString(got) {
		t.Fatalf("status %d, Server-Timing %q", res.StatusCode, got)
	}
}
