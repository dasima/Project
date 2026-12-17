package simulator

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"tracepilot/phase1"
	"tracepilot/phase5/connectors"
)

// 用内存传输替代 HTTP 网络，模拟 Agent 实际读写的三个标准接口。测试不监听端口。
type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func testStore(t *testing.T) *Simulator {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("Git 未安装")
	}
	cfg := connectors.Config{Prometheus: "http://demo.invalid", Loki: "http://demo.invalid", Jaeger: "http://demo.invalid", GitDir: filepath.Join(t.TempDir(), "monitor-git")}
	s, err := New(t.Context(), cfg, "http://demo.invalid")
	if err != nil {
		t.Fatal(err)
	}
	var traces struct {
		ResourceSpans []struct {
			Resource struct {
				Attributes []struct{ Value struct{ StringValue string } }
			}
			ScopeSpans []struct {
				Spans []struct {
					TraceID, SpanID, StartTimeUnixNano, EndTimeUnixNano, Name string
					Attributes                                                []struct {
						Key   string
						Value struct{ StringValue string }
					}
				}
			}
		}
	}
	var logs struct {
		Streams []struct {
			Stream map[string]string `json:"stream"`
			Values [][]string        `json:"values"`
		}
	}
	old := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = old })
	http.DefaultTransport = transport(func(req *http.Request) (*http.Response, error) {
		rec := httptest.NewRecorder()
		enc := json.NewEncoder(rec)
		switch req.URL.Path {
		case "/v1/traces":
			if req.Method != "POST" || json.NewDecoder(req.Body).Decode(&traces) != nil {
				t.Fatal("OTLP 请求格式错误")
			}
			rec.WriteHeader(200)
		case "/loki/api/v1/push":
			if req.Method != "POST" || json.NewDecoder(req.Body).Decode(&logs) != nil {
				t.Fatal("Loki 写入格式错误")
			}
			rec.WriteHeader(204)
		case "/loki/api/v1/query_range":
			enc.Encode(dict{"status": "success", "data": dict{"resultType": "streams", "result": logs.Streams}})
		case "/api/v1/query":
			metrics := httptest.NewRecorder()
			s.Handler().ServeHTTP(metrics, httptest.NewRequest("GET", "/metrics", nil))
			var series []dict
			for _, line := range strings.Split(metrics.Body.String(), "\n") {
				if !strings.HasPrefix(line, "tracepilot_request_p99_ms{") {
					continue
				}
				fields := strings.Fields(line)
				ts, _ := strconv.ParseInt(fields[2], 10, 64)
				name, _, _ := strings.Cut(strings.Split(line, `service="`)[1], `"`)
				series = append(series, dict{"metric": dict{"service": name}, "values": [][]any{{float64(ts) / 1000, fields[1]}}})
			}
			enc.Encode(dict{"status": "success", "data": dict{"resultType": "matrix", "result": series}})
		default:
			if !strings.HasPrefix(req.URL.Path, "/api/traces/") {
				t.Fatal("未知接口", req.URL.Path)
			}
			group := traces.ResourceSpans[0]
			var spans []dict
			for _, span := range group.ScopeSpans[0].Spans {
				var tags []dict
				for _, attr := range span.Attributes {
					tags = append(tags, dict{"key": attr.Key, "value": attr.Value.StringValue})
				}
				start, _ := strconv.ParseInt(span.StartTimeUnixNano, 10, 64)
				end, _ := strconv.ParseInt(span.EndTimeUnixNano, 10, 64)
				spans = append(spans, dict{"operationName": span.Name, "traceID": span.TraceID, "spanID": span.SpanID, "processID": "p1", "startTime": start / 1000, "duration": (end - start) / 1000, "tags": tags})
			}
			enc.Encode(dict{"data": []dict{{"traceID": spans[0]["traceID"], "spans": spans, "processes": dict{"p1": dict{"serviceName": group.Resource.Attributes[0].Value.StringValue}}}}})
		}
		return rec.Result(), nil
	})
	return s
}

func TestSimulateAndRead(t *testing.T) {
	for _, which := range []string{"timeout", "pool", "rate", "release", "empty"} {
		t.Run(which, func(t *testing.T) {
			s := testStore(t)
			rec := httptest.NewRecorder()
			req := httptest.NewRequest("POST", "/simulate", strings.NewReader(fmt.Sprintf(`{"service":"gateway","case":"%s"}`, which)))
			req.Header.Set("Content-Type", "application/json")
			s.Handler().ServeHTTP(rec, req)
			var w Window
			if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &w) != nil || w.Case != which || w.End.Sub(w.Start) != time.Second {
				t.Fatal(rec.Code, rec.Body.String())
			}
			scope := connectors.Scope{Service: w.Service, Selected: w.TraceID, Start: w.Start, End: w.End}
			read := func(name, args string) []phase1.Item {
				r, err := s.cfg.Execute(t.Context(), scope, phase1.ToolCall{Type: "function", Function: phase1.Function{Name: name, Arguments: args}})
				if err != nil || !r.OK {
					t.Fatal(name, r.Code, err)
				}
				return r.Items
			}
			logs := read("search_logs", `{"signal":"error","scope":"service","limit":5}`)
			changes := read("list_changes", `{"kind":"deployment","limit":5}`)
			metrics := read("query_metrics", `{"metric":"request_p99_ms","group_by":"service","step_seconds":15}`)
			if which == "empty" {
				if w.TraceID != "" || len(logs)+len(changes)+len(metrics) != 0 {
					t.Fatal("空场景含证据")
				}
				return
			}
			traces := read("get_trace", fmt.Sprintf(`{"trace_id":"%s","view":"critical_path"}`, w.TraceID))
			if len(logs) != 1 || logs[0].TraceID != w.TraceID || len(traces) != 2 || !strings.Contains(traces[1].Text, scenarios[which].status) || len(metrics) != 1 {
				t.Fatal(logs, traces, metrics)
			}
			if (which == "release") != (len(changes) == 1) {
				t.Fatal("发布记录不符", changes)
			}
			scope.Service = "billing"
			if len(read("list_changes", `{"kind":"all","limit":5}`)) != 0 || len(read("search_logs", `{"signal":"error","scope":"service","limit":1}`)) != 0 {
				t.Fatal("跨服务读取")
			}
		})
	}
}

func TestRejectUnknownScenarioAndUntrustedRepo(t *testing.T) {
	s := testStore(t)
	for _, body := range []string{`{"service":"admin","case":"timeout"}`, `{"service":"gateway","case":"all"}`, `{"service":"billing","case":"pool","url":"bad"}`} {
		r := httptest.NewRequest("POST", "/simulate", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != 400 {
			t.Error(w.Code)
		}
	}
	if err := os.WriteFile(filepath.Join(s.cfg.GitDir, ".git", "tracepilot-demo"), []byte("wrong"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(t.Context(), s.cfg, s.otlp); err == nil {
		t.Fatal("拒绝写入其他仓库")
	}
}
