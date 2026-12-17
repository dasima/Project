package phase1

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

// 教学版只暴露两个工具。若设计稿变更，测试会提醒同步，而不是让两个版本悄悄分叉。
func TestLessonToolSchemasMatchDesign(t *testing.T) {
	full, err := os.ReadFile("../design/contracts/tools.json")
	if err != nil {
		t.Fatal(err)
	}
	var design, lesson []map[string]any
	if err := json.Unmarshal(full, &design); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(toolSchemas, &lesson); err != nil {
		t.Fatal(err)
	}
	var selected []map[string]any
	for _, entry := range design {
		fn, _ := entry["function"].(map[string]any)
		if fn["name"] == "search_logs" || fn["name"] == "get_trace" {
			selected = append(selected, entry)
		}
	}
	if len(lesson) != 2 || !reflect.DeepEqual(selected, lesson) {
		t.Fatal("教学工具与设计稿中的 search_logs、get_trace 不一致")
	}
}

func localCall(name, args string) ToolCall {
	return ToolCall{ID: "call_1", Type: "function", Function: Function{Name: name, Arguments: args}}
}

func TestSearchLogsScopeAndLimit(t *testing.T) {
	f := Fixture{Selected: "gw81", Logs: []Item{
		{ID: "L1", TraceID: "other", Text: "upstream_timeout"},
		{ID: "L2", TraceID: "gw81", Text: "upstream_timeout phase=first_byte"},
		{ID: "L3", TraceID: "gw81", Text: "status=504"},
	}}
	args := `{"signal":"upstream_timeout","scope":"selected_request","limit":1}`
	got := runTool(f, localCall("search_logs", args), nil)
	if !got.OK || got.Truncated || len(got.Items) != 1 || got.Items[0].ID != "L2" {
		t.Fatalf("选定请求恰好一条，不能标为截断。得到 %+v", got)
	}
	service := strings.Replace(args, "selected_request", "service", 1)
	got = runTool(f, localCall("search_logs", service), nil)
	if !got.OK || !got.Truncated || len(got.Items) != 1 || got.Items[0].ID != "L1" {
		t.Fatalf("服务有两条匹配记录，应返回第一条并提示截断。得到 %+v", got)
	}
	f.Selected = ""
	if r := runTool(f, localCall("search_logs", args), nil); r.OK || r.Code != "FORBIDDEN" {
		t.Fatal("未选择请求时不应自动放宽到整个服务")
	}
}

func TestLogSignalFilters(t *testing.T) {
	for _, test := range []struct {
		signal, text string
		match        bool
	}{
		{"http_5xx", "status=504", true},
		{"http_5xx", "status=5040", false},
		{"upstream_timeout", "event=upstream_timeout", true},
		{"pool_wait_timeout", "pool_wait_timeout pool=main", true},
		{"upstream_429", "upstream_status=429", true},
		{"upstream_429", "upstream_status=4290", false},
		{"error", "level=ERROR", true},
		{"error", "level=info status=200", false},
	} {
		if matchesSignal(test.text, test.signal) != test.match {
			t.Errorf("信号筛选失败 %+v", test)
		}
	}
}

func TestGetTraceViewsAndAccess(t *testing.T) {
	f := Fixture{Traces: []Item{
		{ID: "T1", TraceID: "gw81", Text: "span=router.select duration_ms=3 status=OK"},
		{ID: "T2", TraceID: "gw81", Text: "span=atlas.chat duration_ms=8001 status=DEADLINE_EXCEEDED first_byte=false"},
		{ID: "T3", TraceID: "other", Text: "span=other duration_ms=9000 status=ERROR"},
	}}
	allowed := map[string]bool{"gw81": true, "empty": true}
	for _, test := range []struct {
		id, view string
		want     []Item
	}{
		{"gw81", "critical_path", f.Traces[:2]},
		{"gw81", "failed_spans", f.Traces[1:2]},
		{"gw81", "summary", f.Traces[1:2]},
		{"empty", "critical_path", []Item{}},
	} {
		args := `{"trace_id":"` + test.id + `","view":"` + test.view + `"}`
		got := runTool(f, localCall("get_trace", args), allowed)
		if !got.OK || !reflect.DeepEqual(got.Items, test.want) {
			t.Errorf("视图 %s 返回 %+v", test.view, got)
		}
	}
	if got := runTool(f, localCall("get_trace", `{"trace_id":"other","view":"summary"}`), allowed); got.OK || got.Code != "FORBIDDEN" || len(got.Items) > 0 {
		t.Fatalf("不能查询未授权的链路。得到 %+v", got)
	}
}

func TestToolArgumentsAreValidatedByGo(t *testing.T) {
	for _, call := range []ToolCall{
		localCall("search_logs", `{"signal":"error","scope":"service","limit":0}`),
		localCall("search_logs", `{"signal":"error","scope":"service","limit":21}`),
		localCall("search_logs", `{"signal":"other","scope":"service","limit":5}`),
		localCall("search_logs", `{"signal":"error","scope":"all","limit":5}`),
		localCall("search_logs", `{"signal":"error","scope":"service","limit":2,"limit":3}`),
		localCall("search_logs", `{"signal":"error","scope":"service","limit":5,"extra":"secret"}`),
		localCall("get_trace", `{"trace_id":"gw81","view":"all"}`),
		localCall("get_trace", `{"trace_id":"bad.value","view":"summary"}`),
		localCall("get_trace", `{"trace_id":"`+strings.Repeat("x", 65)+`","view":"summary"}`),
		localCall("get_trace", `{"trace_id":"gw81"}`),
		localCall("get_trace", `{"trace_id":"gw81","view":"summary"}{}`),
	} {
		got := runTool(Fixture{}, call, nil)
		if got.OK || got.Code != "INVALID_ARGUMENTS" || len(got.Items) > 0 {
			t.Errorf("参数校验失效 %s，得到 %+v", call.Function.Arguments, got)
		}
	}
	if got := runTool(Fixture{}, localCall("unregistered", `{}`), nil); got.OK || got.Code != "UNKNOWN_TOOL" {
		t.Fatalf("未注册工具应被拒绝。得到 %+v", got)
	}
}
