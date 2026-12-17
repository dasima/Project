package phase2

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"tracepilot/phase1"
	"tracepilot/phase3"
)

// Replay 只消费模型实际能看到的消息。按案例控制查询意图，不访问快照与参考答案。
type Replay struct{ Scenario string }

func (Replay) ModelName() string { return ModelName }
func (p Replay) Complete(ctx context.Context, req phase1.Request) (phase1.Reply, error) {
	if err := ctx.Err(); err != nil {
		return phase1.Reply{}, err
	}
	ask := func(id, name, args string) phase1.Reply {
		return phase1.Reply{FinishReason: "tool_calls", Message: phase1.Message{Role: "assistant", ToolCalls: []phase1.ToolCall{
			{ID: id, Type: "function", Function: phase1.Function{Name: name, Arguments: args}},
		}}}
	}
	tried := map[string]bool{}
	items := map[string]phase1.Item{}
	for _, m := range req.Messages {
		if m.Role != "tool" {
			continue
		}
		tried[m.ToolCallID] = true
		var result phase1.ToolResult
		if err := json.Unmarshal([]byte(m.Content), &result); err != nil {
			return phase1.Reply{}, err
		}
		for _, item := range result.Items {
			items[item.ID] = item
		}
	}
	if !tried["c_log"] {
		return ask("c_log", "search_logs", `{"signal":"upstream_timeout","scope":"service","limit":5}`), nil
	}
	log := items["L1"]
	if log.TraceID != "" && !tried["c_trace"] {
		return ask("c_trace", "get_trace", string(encode(map[string]string{"trace_id": log.TraceID, "view": "critical_path"}))), nil
	}
	if strings.Contains(string(req.Tools), "search_knowledge") && !tried["c_kb"] {
		args := `{"topic":"latency","document_type":"runbook","top_k":2}`
		if p.Scenario == "conflict" {
			args = `{"topic":"connection_pool","document_type":"postmortem","top_k":2}`
		}
		return ask("c_kb", "search_knowledge", args), nil
	}
	report := phase1.Report{Status: "insufficient", Summary: "缺少能与本次日志相互印证的失败跨度，无法确认耗时环节。", NextCheck: "检查时间窗、链路采样和同一请求的失败跨度。", Refs: []string{}, Alternatives: []string{}}
	if log.ID != "" {
		report.Refs = append(report.Refs, log.ID)
	}
	if t, ok := items["T2"]; ok && t.TraceID == log.TraceID && strings.Contains(t.Text, "status=DEADLINE_EXCEEDED") {
		report.Status = "hypothesis"
		report.Refs = append(report.Refs, "T2")
		report.Summary = "请求 " + log.TraceID + " 的路由选择耗时 3 ms，atlas.chat 等待首字节 8001 ms 后超时。尚不能确定是通道变慢还是超时预算过短。"
		if _, ok := items["T1"]; !ok {
			report.Summary = "同一请求的日志与下游失败跨度共同指向首字节超时。"
		}
		report.NextCheck = "对比同一时间窗的下游耗时与调用前剩余超时预算。"
		report.Alternatives = []string{"上游响应变慢", "下游超时预算过短"}
	}
	if k, ok := items["K1"]; ok {
		report.Refs = append(report.Refs, k.ID)
		if report.Status == "insufficient" {
			report.Summary += " 手册只能提供排查方向。"
		} else if strings.Contains(k.Text, "pool-history@") {
			report.Summary += " 历史复盘涉及数据库连接池，本次没有连接池等待证据。"
			report.NextCheck = "先查本次首字节延迟，再核对同一请求是否存在 pool_wait_timeout。"
		} else if strings.Contains(k.Text, "首字节") && strings.Contains(k.Text, "P99") {
			report.NextCheck = "参考 K1，按通道比较首字节延迟 P99 与调用下游前剩余的超时预算。"
		} else {
			report.NextCheck = "人工核对 K1 中的适用条件，再对照当前请求的超时预算。"
		}
	}
	return phase1.Reply{FinishReason: "stop", Message: phase1.Message{Role: "assistant", Content: string(encode(report))}}, nil
}

// Local 与 Worker 共用同一决策函数，适合无数据库时观察三种模式或显式接入真实模型。
func Local(ctx context.Context, i Input, model phase1.Model, retriever phase3.Retriever) (Run, error) {
	if err := i.Normalize(); err != nil {
		return Run{}, err
	}
	r := Run{Input: i, Model: model.ModelName(), ID: "local", Version: Version, Status: "running", Epoch: 1}
	for {
		if err := ctx.Err(); err != nil {
			return r, err
		}
		a, err := Next(r)
		if err != nil {
			return r, err
		}
		if a.Final != nil {
			r.Report = a.Final
			r.Status = "succeeded"
			return r, nil
		}
		step := a.Step(r)
		step.Started = time.Now().UTC()
		step.Result, err = a.Execute(ctx, r, model, retriever)
		finished := time.Now().UTC()
		step.Finished = &finished
		if err != nil {
			return r, err
		}
		step.Status = "succeeded"
		r.Steps = append(r.Steps, step)
		if step.Kind != "model" {
			var out phase1.ToolResult
			if err := json.Unmarshal(step.Result, &out); err != nil {
				return r, errors.New("工具结果格式错误")
			}
			r.Evidence = append(r.Evidence, out.Items...)
		}
	}
}
