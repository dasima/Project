package model

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"tracepilot/phase1"
	"tracepilot/phase2"
	"tracepilot/phase5/connectors"
)

type Play struct{ Signal, Metric, Topic, Log, Span, Summary, Next string }

var samples = map[string]Play{
	"timeout": {"upstream_timeout", "first_byte_p99_ms", "latency", "level=error upstream_timeout status=504", "span=atlas.chat duration_ms=8001 status=DEADLINE_EXCEEDED first_byte=false", "同一请求的超时日志与下游等待首字节超时相符。", "比较各通道的首字节 P99 和下游剩余超时预算。"},
	"pool":    {"pool_wait_timeout", "db_pool_usage_ratio", "connection_pool", "level=error pool_wait_timeout status=503", "span=db.acquire duration_ms=4000 status=DEADLINE_EXCEEDED", "请求在取得数据库连接前等待超时。", "对照连接池使用率、慢事务和归还连接的耗时。"},
	"rate":    {"upstream_429", "upstream_429_ratio", "rate_limit", "level=error upstream_429 status=429", "span=atlas.chat duration_ms=150 status=RESOURCE_EXHAUSTED", "同一请求的 429 和资源额度耗尽跨度相互印证。", "比较各通道 429 比例、请求速率和可用配额。"},
	"release": {"error", "http_5xx_ratio", "release", "level=error status=500 version=v2", "span=handler.v2 duration_ms=35 status=ERROR", "现场日志与 v2 处理跨度都出现错误。发布时间相近不足以判定因果。", "按版本对比错误率，核对流量分配与发布批次。"},
	"empty":   {"upstream_timeout", "http_5xx_ratio", "latency", "", "", "", "检查查询时间窗、采样和采集链路。"},
}

func snapshot(r phase2.Run, a phase2.Action) phase1.ToolResult {
	p := samples[r.Case]
	at := r.Start.Add(time.Second).Format(time.RFC3339Nano)
	result := phase1.ToolResult{OK: true, Items: []phase1.Item{}}
	invalid := phase1.ToolResult{Code: "INVALID_ARGUMENTS", Items: []phase1.Item{}}
	if a.Call.Type != "function" || a.Call.Function.Name != a.Name {
		return invalid
	}
	f := phase1.Fixture{Logs: []phase1.Item{{ID: "L1", At: at, TraceID: "gw81", Text: p.Log}}, Traces: []phase1.Item{{ID: "T1", At: at, TraceID: "gw81", Text: "span=router.select duration_ms=3 status=OK"}, {ID: "T2", At: at, TraceID: "gw81", Text: p.Span}}}
	if r.Case == "empty" {
		f = phase1.Fixture{}
	}
	switch a.Name {
	case "search_logs", "get_trace":
		return phase1.Execute(f, a.Call, a.Allowed)
	case "list_changes":
		kind, _, ok := connectors.ChangeArgs(a.Call.Function.Arguments)
		if !ok {
			return invalid
		}
		if r.Case == "release" && (kind == "all" || kind == "deployment") {
			result.Items = append(result.Items, phase1.Item{At: at, Text: "kind=deployment version=v2"})
		}
	case "query_metrics":
		metric, _, _, ok := connectors.MetricArgs(a.Call.Function.Arguments)
		if !ok {
			return invalid
		}
		if r.Case == "empty" || metric != p.Metric {
			return result
		}
		v := map[string]string{"rate": "0.31", "pool": "0.98", "timeout": "8001", "release": "0.12"}
		result.Items = append(result.Items, phase1.Item{At: at, Text: "metric=" + p.Metric + " value=" + v[r.Case]})
	}
	return result
}

type Replay struct{ Case string }

func (Replay) ModelName() string { return "field-replay-v1" }
func (p Replay) Complete(ctx context.Context, r phase1.Request) (phase1.Reply, error) {
	play := samples[p.Case]
	seen := map[string]bool{}
	items := map[string]phase1.Item{}
	for _, m := range r.Messages {
		if m.Role != "tool" {
			continue
		}
		seen[m.ToolCallID] = true
		var res phase1.ToolResult
		if err := json.Unmarshal([]byte(m.Content), &res); err != nil {
			return phase1.Reply{}, err
		}
		for _, it := range res.Items {
			items[it.ID] = it
		}
	}
	ask := func(calls ...phase1.ToolCall) phase1.Reply {
		return phase1.Reply{FinishReason: "tool_calls", Message: phase1.Message{Role: "assistant", ToolCalls: calls}}
	}
	call := func(id, name string, v any) phase1.ToolCall {
		return phase1.ToolCall{ID: id, Type: "function", Function: phase1.Function{Name: name, Arguments: string(pack(v))}}
	}
	if !seen["log"] {
		return ask(call("log", "search_logs", map[string]any{"signal": play.Signal, "scope": "service", "limit": 5}), call("metrics", "query_metrics", map[string]any{"metric": play.Metric, "group_by": "service", "step_seconds": 15})), nil
	}
	if !seen["changes"] {
		var calls []phase1.ToolCall
		if id := items["L1"].TraceID; id != "" {
			calls = append(calls, call("trace", "get_trace", map[string]string{"trace_id": id, "view": "critical_path"}))
		}
		calls = append(calls, call("changes", "list_changes", map[string]any{"kind": "all", "limit": 5}))
		return ask(calls...), nil
	}
	if !seen["kb"] && strings.Contains(string(r.Tools), "search_knowledge") {
		return ask(call("kb", "search_knowledge", map[string]any{"topic": play.Topic, "document_type": "all", "top_k": 3})), nil
	}
	rep := phase1.Report{Status: "insufficient", Summary: "缺少同一请求的日志与失败跨度，知识和相邻变更都不足以判断原因。", NextCheck: "检查时间窗、日志和链路采样情况。", Refs: []string{}, Alternatives: []string{}}
	if l := items["L1"]; l.ID != "" {
		rep.Refs = append(rep.Refs, l.ID)
		for _, id := range []string{"T1", "T2", "T3", "T4", "T5"} {
			if t := items[id]; t.TraceID == l.TraceID && pair(l.Text, t.Text) == p.Case && p.Case != "empty" {
				rep.Refs = append(rep.Refs, id)
				rep.Status = "hypothesis"
				rep.Summary = play.Summary
				rep.NextCheck = play.Next
				break
			}
		}
	}
	for _, id := range []string{"M1", "C1", "K1"} {
		if _, ok := items[id]; ok {
			rep.Refs = append(rep.Refs, id)
		}
	}
	return phase1.Reply{FinishReason: "stop", Message: phase1.Message{Role: "assistant", Content: string(pack(rep))}}, ctx.Err()
}
func pair(log, span string) string {
	has := func(l, t string) bool {
		return strings.Contains(" "+log+" ", " "+l+" ") && strings.Contains(" "+span+" ", " "+t+" ")
	}
	switch {
	case has("upstream_timeout", "status=DEADLINE_EXCEEDED") && strings.Contains(span, "span=atlas.chat "):
		return "timeout"
	case has("pool_wait_timeout", "status=DEADLINE_EXCEEDED") && strings.Contains(span, "span=db.acquire "):
		return "pool"
	case has("upstream_429", "status=RESOURCE_EXHAUSTED"):
		return "rate"
	case has("status=500", "status=ERROR") && strings.Contains(span, "span=handler.v2 "):
		return "release"
	}
	return ""
}
func verify(text string, items map[string]phase1.Item, selected string) (phase1.Report, error) {
	var r phase1.Report
	if phase1.ValidateReportShape(text) != nil || json.Unmarshal([]byte(text), &r) != nil || len(r.Refs) > 12 {
		return r, phase2.ErrInput
	}
	// 先复用通用格式、数组、长度与已读引用检查。现场条件由下方多场景规则单独校验。
	test := r
	test.Status = "insufficient"
	if _, err := phase1.Verify(string(pack(test)), items, ""); err != nil {
		return r, err
	}
	if r.Status == "insufficient" {
		return r, nil
	}
	if r.Status != "hypothesis" {
		return r, phase2.ErrInput
	}
	trace := selected
	valid := false
	for _, id := range r.Refs {
		if !strings.HasPrefix(id, "L") && !strings.HasPrefix(id, "T") {
			continue
		}
		item := items[id]
		if trace == "" {
			trace = item.TraceID
		}
		if trace == "" || item.TraceID != trace {
			return r, phase2.ErrInput
		}
		if strings.HasPrefix(id, "L") {
			for _, key := range r.Refs {
				if strings.HasPrefix(key, "T") && pair(item.Text, items[key].Text) != "" {
					valid = true
				}
			}
		}
	}
	if !valid {
		return r, phase2.ErrInput
	}
	return r, nil
}
