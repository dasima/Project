package phase1

import (
	"context"
	"encoding/json"
	"errors"
)

// 这四份教材共用一个故障。刻意只改变一个条件，方便对照工具的行为。
type Case struct {
	ID, Title string
	Fixture   Fixture
}

func Cases() []Case {
	base := Fixture{
		Selected: "gw81",
		Question: "Go 网关 14:05 起出现 504。已选定请求 gw81，先查哪个环节？",
		Logs: []Item{
			{"L1", "2026-12-16T14:05:18+08:00", "gw81", "provider=atlas upstream_timeout phase=first_byte elapsed_ms=8001 status=504"},
		},
		Traces: []Item{
			{"T1", "2026-12-16T14:05:10+08:00", "gw81", "span=router.select duration_ms=3 status=OK"},
			{"T2", "2026-12-16T14:05:10+08:00", "gw81", "span=atlas.chat duration_ms=8001 status=DEADLINE_EXCEEDED first_byte=false"},
		},
	}
	serial := base
	serial.Selected = ""
	serial.Question = "Go 网关 14:05 起出现 504。没有请求号，能从日志找一个失败请求再查链路吗？"
	mismatch := base
	mismatch.Traces = []Item{{"T2", "2026-12-16T14:05:10+08:00", "other", "span=atlas.chat duration_ms=8001 status=DEADLINE_EXCEEDED"}}
	return []Case{
		{"parallel", "已知请求号，一轮提出两个调用", base},
		{"serial", "先查日志，再用请求号查链路", serial},
		{"mismatch", "两条记录都超时，能拼在一起吗？", mismatch},
		{"badargs", "参数超出限制，如何修正？", base},
	}
}

// Replay 用预设工具决策替代模型推理。工具执行、回填、证据校验仍由真实 Go 代码完成。
// 切换到 Client 时无需修改 Run。模拟器不会读取密钥，也不会联网。
type Replay struct{ CaseID string }

func (Replay) ModelName() string { return "offline-replay" }

func (m Replay) Complete(_ context.Context, req Request) (Reply, error) {
	logs := ToolCall{"call_log_01", "function", Function{"search_logs", `{"signal":"upstream_timeout","scope":"selected_request","limit":5}`}}
	trace := ToolCall{"call_trace_01", "function", Function{"get_trace", `{"trace_id":"gw81","view":"critical_path"}`}}
	ask := func(calls ...ToolCall) Reply {
		return Reply{FinishReason: "tool_calls", Message: Message{Role: "assistant", ToolCalls: calls}}
	}

	// 从真正回填的消息读取信息，不直接访问快照。模拟回复只适用于这四个练习。
	var haveLog, haveTrace, failedArgs bool
	var foundID string
	for _, msg := range req.Messages {
		if msg.Role != "tool" {
			continue
		}
		var result ToolResult
		if err := json.Unmarshal([]byte(msg.Content), &result); err != nil {
			return Reply{}, err
		}
		if result.Code == "INVALID_ARGUMENTS" {
			failedArgs = true
		}
		for _, item := range result.Items {
			switch item.ID {
			case "L1":
				haveLog = true
				foundID = item.TraceID
			case "T2":
				haveTrace = true
			}
		}
	}
	if len(req.Messages) == 2 {
		switch m.CaseID {
		case "parallel", "mismatch":
			return ask(logs, trace), nil
		case "serial":
			logs.Function.Arguments = `{"signal":"upstream_timeout","scope":"service","limit":5}`
			return ask(logs), nil
		case "badargs":
			logs.ID = "call_bad_01"
			logs.Function.Arguments = `{"signal":"upstream_timeout","scope":"selected_request","limit":99}`
			return ask(logs), nil
		default:
			return Reply{}, errors.New("没有这个模拟案例")
		}
	}
	if failedArgs && len(req.Messages) == 4 {
		return ask(logs, trace), nil
	}
	if m.CaseID == "serial" && haveLog && len(req.Messages) == 4 {
		args, _ := json.Marshal(map[string]string{"trace_id": foundID, "view": "critical_path"})
		trace.Function.Arguments = string(args)
		return ask(trace), nil
	}
	r := Report{Status: "insufficient", Summary: "缺少能与此次超时相互印证的调用链，无法确认耗时环节。", Refs: []string{}, NextCheck: "按同一时间窗和请求号补查失败跨度，并检查采样情况。", Alternatives: []string{}}
	if haveLog {
		r.Refs = []string{"L1"}
	}
	if haveLog && haveTrace {
		r = Report{Status: "hypothesis", Summary: "请求 gw81 在等待 atlas.chat 首字节时超时，调用耗时 8001 毫秒。现有证据无法区分上游变慢和超时预算过短。", Refs: []string{"L1", "T2"}, NextCheck: "对比同一时间窗各通道的首字节延迟，并核对进入下游前剩余的超时预算。", Alternatives: []string{"上游服务或链路变慢", "网关分配给下游的超时预算过短"}}
	}
	content, err := json.Marshal(r)
	return Reply{FinishReason: "stop", Message: Message{Role: "assistant", Content: string(content)}}, err
}
