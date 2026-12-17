package phase2

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestHTTPGuard(t *testing.T) {
	h := (&Store{}).Handler("127.0.0.1:8932")
	for _, c := range []struct {
		method, path, host, origin, body string
		want                             int
	}{
		{"GET", "/", "wrong.site", "", "", 403},
		{"GET", "/", "127.0.0.1:8932", "", "", 200},
		{"GET", "/v1/runs/bad/events?after=-1", "127.0.0.1:8932", "", "", 400},
		{"GET", "/v1/runs/bad", "127.0.0.1:8932", "", "", 404},
		{"POST", "/v1/sessions", "127.0.0.1:8932", "https://other.test", "{}", 403},
		{"POST", "/v1/sessions", "127.0.0.1:8932", "", `{"service_id":"other"}`, 403},
		{"POST", "/v1/runs", "127.0.0.1:8932", "", `{"owner_id":"forged"}`, 400},
		{"POST", "/v1/runs", "127.0.0.1:8932", "", "{}", 400},
		{"POST", "/v1/runs/bad/review", "127.0.0.1:8932", "", `{"decision":"approve"}`, 400},
	} {
		r := httptest.NewRequest(c.method, "http://"+c.host+c.path, strings.NewReader(c.body))
		r.Header.Set("Origin", c.origin)
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != c.want {
			t.Fatalf("%s %s got %d", c.method, c.path, w.Code)
		}
	}
}

// SSE 断线之后让 Worker 单独跑到终态，用 Last-Event-ID 从已确认的游标续读。
func TestHTTPRecovery(t *testing.T) {
	s := postgresSandbox(t)
	server := httptest.NewUnstartedServer(nil)
	server.Config.Handler = s.Handler(server.Listener.Addr().String())
	server.Start()
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	call := func(method, path, body, key string, status int) []byte {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, server.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		if method == "GET" {
			req.Header.Set("Last-Event-ID", key)
		} else {
			req.Header.Set("Idempotency-Key", key)
		}
		res, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != status {
			t.Fatalf("%s %s HTTP %d %s %v", method, path, res.StatusCode, b, err)
		}
		return b
	}
	var meta struct {
		ID      string `json:"run_id"`
		Session string `json:"session_id"`
	}
	if err := json.Unmarshal(call("POST", "/v1/sessions", `{"service_id":"gateway"}`, "", 201), &meta); err != nil {
		t.Fatal(err)
	}
	payload := fmt.Sprintf(`{"session_id":%q,"case":"lost","mode":"off"}`, meta.Session)
	if err := json.Unmarshal(call("POST", "/v1/runs", payload, "retry", 202), &meta); err != nil {
		t.Fatal(err)
	}
	base := "/v1/runs/" + meta.ID
	call("POST", "/v1/runs", payload, "retry", 200)
	call("POST", "/v1/runs", strings.Replace(payload, "lost", "slow", 1), "retry", 409)
	call("PUT", base+"/feedback", `{"rating":"useful"}`, "", 409)
	req, _ := http.NewRequestWithContext(ctx, "GET", server.URL+base+"/events", nil)
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 6)
	_, err = io.ReadFull(resp.Body, b)
	resp.Body.Close()
	if err != nil || string(b) != "id: 1\n" {
		t.Fatalf("首个 SSE 事件 %q %v", b, err)
	}
	w := Worker{Store: s, Owner: "http-worker", TTL: testLease}
	run := func() {
		t.Helper()
		if err := w.Process(ctx, testClaim(t, s, meta.ID, w.Owner)); err != nil {
			t.Fatal(err)
		}
	}
	run()
	waiting := testRun(t, s, meta.ID, "waiting_review")
	retry := fmt.Sprintf(`{"decision":"resume","reason":"已在测试服务核实","last_seq":%d}`, waiting.Seq)
	call("POST", base+"/review", retry, "", 200)
	call("POST", base+"/review", retry, "", 409)
	run()
	ok := testRun(t, s, meta.ID, "succeeded")
	tail := string(call("GET", base+"/events?after=0", "", "1", 200))
	if !strings.HasPrefix(tail, "id: 2\n") || strings.Count(tail, "event: progress") != int(ok.Seq-1) || !strings.Contains(tail, `"type":"succeeded"`) || strings.Contains(tail, "已在测试服务核实") {
		t.Fatal("SSE 补发错误或含有复核备注", tail)
	}
	call("GET", base+"/events", "", "9999", 409)
	call("GET", base, "", "", 200)
	call("PUT", base+"/feedback", `{"rating":"useful"}`, "", 204)
	call("PUT", base+"/feedback", `{"rating":"misleading","note":"教学"}`, "", 204)
	call("POST", base+"/cancel", "{}", "", 200)
	testRun(t, s, meta.ID, "succeeded")
}
