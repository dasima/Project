package telemetry

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestMetricsBoundedLabels(t *testing.T) {
	s := snapshot{runs: map[string]int64{"succeeded": 5, "queued": 2, "private-data": 42}, steps: map[[2]string]int64{{"tool", "failed"}: 3, {"model", "succeeded"}: 7, {"secret", "secret"}: 1}, input: 105, output: 17, unknown: 2, p95: 1.2}
	body := s.render(true)
	for _, line := range []string{`tracepilot_db_up 1`, `tracepilot_runs{status="queued"} 2`, `tracepilot_steps{kind="tool",status="failed"} 3`, `tracepilot_model_tokens{direction="input"} 105`, `tracepilot_unknown_usage 2`, `tracepilot_run_p95_seconds 1.2`} {
		if !strings.Contains(body, line+"\n") {
			t.Fatal("缺少聚合指标", line)
		}
	}
	if strings.Contains(body, "secret") || strings.Contains(body, "private-data") {
		t.Fatal("非固定标签泄露")
	}
	if strings.Count(body, "\ntracepilot_runs{") != 6 || strings.Count(body, "\ntracepilot_steps{") != 15 {
		t.Fatal("标签基数变化")
	}
	w := httptest.NewRecorder()
	Metrics(nil).ServeHTTP(w, httptest.NewRequest("GET", "/metrics", nil))
	if w.Code != 200 || !strings.Contains(w.Body.String(), "tracepilot_db_up 0") || strings.Contains(w.Body.String(), "tracepilot_steps") {
		t.Fatal("数据库不可用时应该只报告状态")
	}
	w = httptest.NewRecorder()
	Metrics(nil).ServeHTTP(w, httptest.NewRequest("POST", "/metrics", nil))
	if w.Code != 405 {
		t.Fatal("不应接受写操作")
	}
}

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// 用假 Transport 捕获完整 HTTP 请求，不启动监听或向外发送任何数据。
func TestSpanPayload(t *testing.T) {
	before := exports[0].Load()
	sent := make(chan []byte, 2)
	old := client
	client = &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != "http://127.0.0.1:18939/v1/traces" || r.Header.Get("Content-Type") != "application/json" || r.Method != "POST" || r.Context().Err() != nil {
			t.Error("OTLP 协议错误")
		}
		b, _ := io.ReadAll(r.Body)
		sent <- b
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader("{}"))}, nil
	})}
	defer func() { client = old }()
	t.Setenv("TP_OTLP_ENDPOINT", "http://127.0.0.1:18939")
	ctx, cancel := context.WithCancel(t.Context())
	end := Span(ctx, "10000000-0000-4000-8000-000000000001", "agent.execute")
	cancel()
	end(errors.New("private-error"))
	end(nil)
	select {
	case b := <-sent:
		if !json.Valid(b) || strings.Contains(string(b), "private-error") {
			t.Fatal("错误内容不应写入追踪")
		}
		for _, part := range []string{`"traceId":"10000000000040008000000000000001"`, `"code":2`, `"stringValue":"tracepilot-team"`, `"name":"agent.execute"`, `"key":"run.id"`} {
			if !strings.Contains(string(b), part) {
				t.Fatalf("缺少 %s", part)
			}
		}
	case <-time.After(time.Second):
		t.Fatal("未收到导出请求")
	}
	deadline := time.Now().Add(time.Second)
	for exports[0].Load() == before && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if exports[0].Load() != before+1 || len(sent) > 0 {
		t.Fatal("重复计数或导出失败")
	}
}

func TestLocalOnly(t *testing.T) {
	for _, addr := range []string{"", "http://example.invalid:18939", "http://user@localhost:18939", "http://localhost:18939/?token=1", "http://127.0.0.1:18939/debug"} {
		if endpoint(addr) != "" {
			t.Fatal("无效端点", addr)
		}
	}
	t.Setenv("TP_OTLP_ENDPOINT", "")
	Span(t.Context(), "x", "x")(nil)
	t.Setenv("TP_OTLP_ENDPOINT", "http://remote.invalid:18939")
	n := exports[1].Load()
	Span(t.Context(), "x", "x")(nil)
	if exports[1].Load() != n+1 {
		t.Fatal("未记录错误配置")
	}
}
