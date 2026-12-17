package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestModelPlannerTurns(t *testing.T) {
	turn := Turn{Question: "请求超时，如何定位？", Available: []string{"logs", "traces"}, Observed: []Evidence{}}
	logEntry := Evidence{ID: "L1", Source: "logs", Text: "payment deadline exceeded"}
	traceEntry := Evidence{ID: "T1", Source: "traces", Text: "payment span 3s"}
	answers := []string{
		`{"tool":"logs"}`,
		`{"tool":"traces"}`,
		`{"tool":"finish","summary":"支付调用耗时达到超时阈值","next_check":"核对支付延迟分位数","refs":["L1","T1"],"insufficient":false}`,
	}
	turns := []Turn{turn,
		{Question: turn.Question, Available: []string{"traces"}, Observed: []Evidence{logEntry}},
		{Question: turn.Question, Available: []string{}, Observed: []Evidence{logEntry, traceEntry}},
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer mock-secret" {
			t.Error("unexpected request path, method or authentication")
		}
		var input struct {
			Model    string
			Messages []struct{ Role, Content string }
		}
		if json.NewDecoder(r.Body).Decode(&input) != nil || input.Model != "test-model" || len(input.Messages) != 2 || input.Messages[0].Role != "system" || input.Messages[1].Role != "user" {
			t.Error("invalid messages")
			w.WriteHeader(400)
			return
		}
		var got Turn
		if json.Unmarshal([]byte(input.Messages[1].Content), &got) != nil || len(got.Observed) >= len(turns) || !reflect.DeepEqual(got, turns[len(got.Observed)]) {
			t.Error("unexpected evidence sent to model")
			w.WriteHeader(400)
			return
		}
		reply, _ := json.Marshal(answers[len(got.Observed)])
		fmt.Fprintf(w, `{"choices":[{"message":{"content":%s},"finish_reason":"stop"}],"usage":{"total_tokens":42}}`, reply)
	}))
	defer srv.Close()
	p, err := NewModelPlanner(srv.URL+"/v1/chat/completions", "test-model", "mock-secret")
	if err != nil {
		t.Fatal(err)
	}
	report, err := investigate(context.Background(), p, Incident{Question: turn.Question, Logs: logEntry.Text, Traces: traceEntry.Text})
	if err != nil || len(report.Steps) != 3 || report.Tokens != 126 || report.Insufficient || len(report.Refs) != 2 || report.Summary == "" {
		t.Fatalf("unexpected investigation: %+v (%v)", report, err)
	}
	for i, want := range []string{"logs", "traces", "finish"} {
		if report.Steps[i].Tool != want {
			t.Fatalf("step %d: expected %s, got %+v", i, want, report.Steps[i])
		}
	}
}

func TestParseModelAction(t *testing.T) {
	turn := Turn{Available: []string{"logs"}, Observed: []Evidence{{ID: "T1", Source: "traces"}}}
	for _, bad := range []string{
		`{"tool":"traces"}`, `{"tool":"shell"}`, `{"tool":"logs","other":true}`, `{"tool":"logs","tool":"logs"}`,
		`{"tool":"logs"} {}`, `{"tool":"logs","summary":"ok"}`, `{"tool":"finish"}`,
		`{"tool":"finish","summary":"x","next_check":"y","refs":["T1","T1"],"insufficient":false}`,
		`{"tool":"finish","summary":"x","next_check":"y","refs":["L99"],"insufficient":true}`,
		`{"tool":"finish","summary":"x","next_check":"y","refs":[],"insufficient":false}`,
		`{"tool":"finish","summary":"x","next_check":"y","refs":[],"insufficient":null}`,
		`{"tool":"finish","summary":"` + strings.Repeat("x", 601) + `","next_check":"y","refs":[],"insufficient":true}`,
	} {
		if _, err := parseModelAction(bad, turn); err == nil {
			t.Errorf("accepted invalid action %s", bad)
		}
	}
	if got, err := parseModelAction(`{"tool":"finish","summary":"证据不足","next_check":"补充监控","refs":[],"insufficient":true}`, turn); err != nil || !got.Insufficient {
		t.Fatalf("insufficient evidence: %v", err)
	}
}

func TestModelPlannerEndpoint(t *testing.T) {
	for _, bad := range []string{"http://example.org/v1/chat/completions", "https://example.org/v1", "https://user:secret@example.org/v1/chat/completions", "https://example.org/v1/chat/completions?key=secret", "file:///v1/chat/completions"} {
		if _, err := NewModelPlanner(bad, "mock", ""); err == nil || strings.Contains(err.Error(), "secret") {
			t.Error("unsafe endpoint, or secret in error")
		}
	}
	for _, ok := range []string{"https://example.org/v1/chat/completions", "http://[::1]:8000/v1/chat/completions", "http://localhost:8080/chat/completions"} {
		if _, err := NewModelPlanner(ok, "mock", ""); err != nil {
			t.Fatal(err)
		}
	}
}

func TestModelPlannerErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch strings.Split(r.URL.Path, "/")[1] {
		case "redirect":
			http.Redirect(w, r, "/leaked/chat/completions", http.StatusTemporaryRedirect)
		case "leaked":
			t.Error("followed redirect")
		case "limited":
			http.Error(w, "secret", http.StatusTooManyRequests)
		case "huge":
			fmt.Fprint(w, strings.Repeat("x", 129<<10))
		case "truncated":
			fmt.Fprint(w, `{"choices":[{"message":{"content":"{\"tool\":\"logs\"}"},"finish_reason":"length"}]}`)
		default:
			t.Error("unexpected call")
		}
	}))
	defer srv.Close()
	for _, path := range []string{"redirect", "limited", "huge", "truncated", "cancel"} {
		p, err := NewModelPlanner(srv.URL+"/"+path+"/chat/completions", "mock", "secret")
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		if path == "cancel" {
			cancel()
		}
		_, err = p.Next(ctx, Turn{Question: "慢请求", Available: []string{"logs"}})
		cancel()
		if err == nil || strings.Contains(err.Error(), "secret") || (path == "cancel" && !errors.Is(err, context.Canceled)) {
			t.Errorf("unexpected error handling for %s: %v", path, err)
		}
	}
}
