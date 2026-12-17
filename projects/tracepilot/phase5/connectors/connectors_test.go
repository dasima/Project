package connectors

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"tracepilot/phase1"
)

const alias = "0123456789abcdef0123456789abcdef"
const metricsArgs = `{"metric":"first_byte_p99_ms","group_by":"service","step_seconds":15}`
const logArgs = `{"signal":"error","scope":"service","limit":1}`
const traceArgs = `{"trace_id":"` + alias + `","view":"critical_path"}`

// 测试只经过内存里的 HTTP 传输层，不新开监听端口。
type transport http.HandlerFunc

func (h transport) RoundTrip(r *http.Request) (*http.Response, error) {
	w := httptest.NewRecorder()
	h(w, r)
	return w.Result(), nil
}

func fakeSource(t *testing.T, h transport) string {
	t.Helper()
	previous := httpClient.Transport
	httpClient.Transport = h
	t.Cleanup(func() { httpClient.Transport = previous })
	return "http://local.invalid"
}

func call(name, args string) phase1.ToolCall {
	return phase1.ToolCall{ID: "call1", Type: "function", Function: phase1.Function{Name: name, Arguments: args}}
}
func testScope() Scope {
	start := time.Unix(1777000000, 0).UTC()
	return Scope{Service: "gateway", Start: start, End: start.Add(15 * time.Second)}
}

func TestFixedQueries(t *testing.T) {
	s := testScope()
	url := fakeSource(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" {
			t.Error("写请求")
		}
		q := r.URL.Query().Get("query")
		switch r.URL.Path {
		case "/api/v1/query":
			if !strings.Contains(q, `tracepilot_first_byte_p99_ms{service="gateway"}`) {
				t.Error(q)
			}
			fmt.Fprint(w, `{"status":"success","data":{"resultType":"matrix","result":[{"metric":{"service":"gateway"},"values":[[1777000000,"2"],[1777000001,"8001"],[1777000015,"9999"]]},{"metric":{"service":"billing"},"values":[[1777000000,"99999"]]}]}}`)
		case "/loki/api/v1/query_range":
			if !strings.Contains(q, `service="gateway"`) || r.URL.Query().Get("limit") != "2" {
				t.Error(q)
			}
			fmt.Fprintf(w, `{"status":"success","data":{"resultType":"streams","result":[{"stream":{"service":"gateway"},"values":[["1777000015000000000","trace=%[1]s level=error status=502"],["1777000001000000000","trace=%[1]s level=error status=504 password=private"],["1777000000000000000","trace=%[1]s level=error status=500"]]},{"stream":{"service":"billing"},"values":[["1777000009000000000","trace=%[1]s level=error status=500"]]}]}}`, alias)
		case "/api/traces/" + alias:
			fmt.Fprintf(w, `{"data":[{"traceID":"%[1]s","processes":{"p1":{"serviceName":"gateway"},"p2":{"serviceName":"billing"}},"spans":[{"traceID":"%[1]s","processID":"p2","operationName":"secret","startTime":1777000000000000,"duration":20},{"traceID":"%[1]s","processID":"p1","operationName":"router","startTime":1777000000000000,"duration":3000},{"traceID":"%[1]s","processID":"p1","operationName":"atlas.chat","startTime":1777000000003000,"duration":8001000,"tags":[{"key":"tracepilot.status","value":"DEADLINE_EXCEEDED"}]}]}]}`, alias)
		default:
			t.Errorf("unexpected %s", r.URL.Path)
			w.WriteHeader(404)
		}
	})
	c := Config{Prometheus: url, Loki: url, Jaeger: url}
	m, err := c.Execute(t.Context(), s, call("query_metrics", metricsArgs))
	if err != nil || len(m.Items) != 1 || !strings.Contains(m.Items[0].Text, "value=8001") {
		t.Fatal(m, err)
	}
	l, err := c.Execute(t.Context(), s, call("search_logs", logArgs))
	if err != nil || !l.Truncated || len(l.Items) != 1 || l.Items[0].Text != "level=error status=504" {
		t.Fatal(l, err)
	}
	s.Allowed = map[string]bool{l.Items[0].TraceID: true}
	for _, view := range []string{"summary", "failed_spans", "critical_path"} {
		x, err := c.Execute(t.Context(), s, call("get_trace", strings.Replace(traceArgs, "critical_path", view, 1)))
		n := 1
		if view == "critical_path" {
			n = 2
		}
		if err != nil || len(x.Items) != n || x.Items[n-1].ID != "T2" || !strings.Contains(x.Items[n-1].Text, "DEADLINE_EXCEEDED") {
			t.Fatal(x, err)
		}
	}
}
func TestDenyOutsideScope(t *testing.T) {
	c := Config{}
	for _, q := range []phase1.ToolCall{
		call("query_metrics", strings.Replace(metricsArgs, "15", "1", 1)),
		call("query_metrics", strings.Replace(metricsArgs, "service", "query", 1)),
		call("search_logs", strings.Replace(logArgs, "1", "0", 1)),
		call("search_logs", strings.Replace(logArgs, "1", `2,"limit":3`, 1)),
		call("search_logs", strings.Replace(logArgs, "1", `1,"service":"billing"`, 1)),
		call("search_logs", strings.Replace(logArgs, "service", "selected_request", 1)),
		call("get_trace", traceArgs), call("list_changes", `{"kind":"all","limit":11}`), call("write", `{}`),
	} {
		x, err := c.Execute(t.Context(), testScope(), q)
		if err != nil || x.OK || x.Code == "" {
			t.Fatal("参数错误不应发出查询", x, err)
		}
	}
	s := testScope()
	s.Service = "unknown"
	if x, _ := c.Execute(t.Context(), s, call("query_metrics", metricsArgs)); x.Code != "FORBIDDEN" {
		t.Fatal(x)
	}
	s = testScope()
	s.End = s.Start.Add(31 * time.Minute)
	if x, _ := c.Execute(t.Context(), s, call("query_metrics", metricsArgs)); x.Code != "FORBIDDEN" {
		t.Fatal(x)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := c.Execute(ctx, testScope(), call("query_metrics", metricsArgs)); err == nil {
		t.Fatal("忽略取消")
	}
}
func TestSourceErrorsAreNotEmptyEvidence(t *testing.T) {
	for _, status := range []int{200, 302, 503} {
		url := fakeSource(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Location", "/unsafe")
			w.WriteHeader(status)
			fmt.Fprint(w, "bad-response-may-have-secrets")
		})
		c := Config{Loki: url}
		result, err := c.Execute(t.Context(), testScope(), call("search_logs", logArgs))
		if err == nil || result.OK || result.Code != "SOURCE_UNAVAILABLE" || strings.Contains(err.Error(), "secrets") {
			t.Fatal(err, result)
		}
	}
}
