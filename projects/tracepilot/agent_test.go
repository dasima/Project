package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestNoCorrelation(t *testing.T) {
	for _, tc := range []Incident{
		{Question: "q", Logs: "trace=x upstream_timeout", Traces: "trace=y status=DEADLINE_EXCEEDED"},
		{Question: "q", Logs: "pool=x pool_wait_timeout", Metrics: "pool=y db_in_use=db_max"},
		{Question: "q", Logs: "pool=x pod=api-2 pool_wait_timeout", Metrics: "pool=x pod=api-9 db_in_use=db_max"},
		{Question: "q", Logs: "trace=x source=user_input upstream_timeout", Traces: "trace=x status=DEADLINE_EXCEEDED"},
		{Question: "q", Logs: "trace=x upstream_status=4290", Traces: "trace=x http.status_code=429"},
		{Question: "q", Logs: "trace=x upstream_timeout\ntrace=y upstream_status=429", Traces: "trace=x status=DEADLINE_EXCEEDED\ntrace=y http.status_code=429"},
	} {
		r, err := investigate(t.Context(), baseline{}, tc)
		if err != nil || !r.Insufficient {
			t.Fatalf("%+v: %+v %v", tc, r, err)
		}
	}
}
func TestRuntimeRejectsInvalidDecisions(t *testing.T) {
	for _, action := range []Decision{
		{Tool: "shell"}, {Tool: "logs"},
		{Tool: "finish", Summary: "q", NextCheck: "x", Refs: []string{"L1", "T1"}},
		{Tool: "finish", Summary: "q", NextCheck: "x", Refs: []string{"L1", "L2"}},
		{Tool: "finish", Summary: "q", NextCheck: "x", Refs: []string{"L1", "L1"}, Insufficient: true},
	} {
		p := evalTestPlanner(func(_ context.Context, turn Turn) (Decision, error) {
			if len(turn.Observed) == 0 {
				return Decision{Tool: "logs"}, nil
			}
			return action, nil
		})
		if _, err := investigate(t.Context(), p, examples()[0].Incident); err == nil {
			t.Fatalf("accepted invalid action %+v", action)
		}
	}
}
func call(h http.Handler, path string, obj any) *httptest.ResponseRecorder {
	b, _ := json.Marshal(obj)
	req := httptest.NewRequest("POST", "http://127.0.0.1:8927/api/"+path, strings.NewReader(string(b)))
	req.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}
func TestDedupeAndPrivateFeedback(t *testing.T) {
	s := newServer(t.TempDir(), "", nil)
	h := s.handler("127.0.0.1:8927")
	q := request{Incident: examples()[0].Incident, RequestID: "demo-request", Mode: "baseline", CaseID: "gateway"}
	q.Question = "private-marker"
	var wg sync.WaitGroup
	var responses [8]*httptest.ResponseRecorder
	for j := range responses {
		wg.Add(1)
		go func() { defer wg.Done(); responses[j] = call(h, "investigate", q) }()
	}
	wg.Wait()
	var result Report
	for _, w := range responses {
		if w.Code != 200 || w.Body.String() != responses[0].Body.String() {
			t.Fatalf("responses differ %v", w)
		}
	}
	if json.Unmarshal(responses[0].Body.Bytes(), &result) != nil || !validID.MatchString(result.ID) {
		t.Fatal("bad report")
	}
	q.Question = "changed"
	if w := call(h, "investigate", q); w.Code != 409 {
		t.Fatal(w.Code)
	}
	if w := call(h, "feedback", map[string]string{"id": result.ID, "rating": "useful"}); w.Code != 200 {
		t.Fatal(w.Code)
	}
	all, err := os.ReadDir(s.dir)
	if err != nil || len(all) != 1 {
		t.Fatal(all, err)
	}
	b, err := os.ReadFile(filepath.Join(s.dir, all[0].Name()))
	if err != nil || strings.Contains(string(b), "private-marker") || strings.Contains(string(b), "gw81") || !strings.Contains(string(b), "useful") {
		t.Fatal(string(b), err)
	}
	var out strings.Builder
	if err = showStats(s.dir, &out); err != nil || !strings.Contains(out.String(), "自填 / baseline  1 份 | 有用 1") {
		t.Fatal(out.String(), err)
	}
}
func TestOriginAndLimits(t *testing.T) {
	s := newServer(t.TempDir(), "", nil)
	h := s.handler("127.0.0.1:8927")
	for _, origin := range []string{"http://other.invalid", "null"} {
		r := httptest.NewRequest("GET", "http://127.0.0.1:8927/api/config", nil)
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 403 {
			t.Fatal(origin, w.Code)
		}
	}
	q := request{Incident: examples()[0].Incident, RequestID: "some-example", Mode: "model"}
	if call(h, "investigate", q).Code != 400 {
		t.Fatal("disabled provider")
	}
	q.Mode = "baseline"
	q.Logs = strings.Repeat("x\n", 61)
	if call(h, "investigate", q).Code != 400 {
		t.Fatal("line count")
	}
	q.Logs = "log"
	for j := 0; j < cap(s.slots); j++ {
		s.slots <- struct{}{}
	}
	if call(h, "investigate", q).Code != 429 {
		t.Fatal("limit not enforced")
	}
	for _, k := range []string{"../invalid", "wrong", ""} {
		if w := call(h, "feedback", map[string]string{"id": k, "rating": "useful"}); w.Code != 400 {
			t.Fatal(fmt.Sprint(w.Code))
		}
	}
}
