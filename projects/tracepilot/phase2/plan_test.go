package phase2

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"tracepilot/phase1"
	"tracepilot/phase3"
	"tracepilot/phase3/knowledge"
)

// 在内存里跑与 Worker 一致的决策链。所有测试均使用本地模拟模型和手册。
func planLocal(t *testing.T, scenario, mode string) Run {
	t.Helper()
	var retriever phase3.Retriever
	if mode == "direct" {
		index, err := knowledge.New(t.Context(), knowledge.DefaultDocuments(), nil)
		if err != nil {
			t.Fatal(err)
		}
		retriever.Index = index
	}
	r, err := Local(t.Context(), Input{Case: scenario, Mode: mode}, Replay{Scenario: scenario}, retriever)
	if err != nil || !r.Done() || r.Status != "succeeded" || r.Report == nil {
		t.Fatalf("本机执行失败，状态 %q，错误 %v", r.Status, err)
	}
	return r
}

// 在每个提交点都丢弃内存，只保留步骤。接管后只能发出原本的下一步。
func TestPlanReplayFromCommittedPrefix(t *testing.T) {
	for _, mode := range []string{"off", "direct"} {
		t.Run(mode, func(t *testing.T) {
			completed := planLocal(t, "serial", mode)
			for n := 0; n <= len(completed.Steps); n++ {
				var r Run
				if err := json.Unmarshal(encode(completed), &r); err != nil {
					t.Fatal(err)
				}
				r.Steps = r.Steps[:n]
				r.Status, r.Report, r.Evidence, r.Epoch = "running", nil, nil, 2
				a, err := Next(r)
				if err != nil {
					t.Fatalf("恢复第 %d 步之后 %v", n, err)
				}
				if n == len(completed.Steps) {
					if !reflect.DeepEqual(a.Final, completed.Report) {
						t.Fatal("凭步骤无法还原最终报告")
					}
					continue
				}
				got, want := a.Step(r), completed.Steps[n]
				if got.Number != n+1 || got.Epoch != 2 || got.Status != "sent" || got.Kind != want.Kind ||
					got.Name != want.Name || got.CallID != want.CallID || !bytes.Equal(got.Input, want.Input) {
					t.Fatalf("提交 %d 条后重建了错误的动作 %+v", n, got)
				}
				if a.Kind != "model" {
					continue
				}
				msgs := a.Request.Messages
				if len(msgs) != n+2 || (n == 0 && strings.Contains(string(encode(a.Request)), "gw81")) {
					t.Fatalf("请求历史长度或首轮隔离错误，已提交 %d", n)
				}
				if strings.Contains(string(a.Request.Tools), "search_knowledge") != (mode == "direct") {
					t.Fatal("工具列表与检索开关不一致")
				}
				for j := 2; j < len(msgs); j += 2 {
					if msgs[j].Role != "assistant" || len(msgs[j].ToolCalls) != 1 || msgs[j+1].Role != "tool" ||
						msgs[j+1].ToolCallID != msgs[j].ToolCalls[0].ID {
						t.Fatalf("第 %d 条消息缺失调用配对", j)
					}
				}
			}
		})
	}
}

func TestPlanRAGAndFieldEvidence(t *testing.T) {
	for _, tc := range []struct {
		scenario, mode, status, source string
		refs                           []string
	}{
		{"serial", "off", "hypothesis", "", []string{"L1", "T2"}},
		{"serial", "direct", "hypothesis", "gw-first-byte", []string{"L1", "T2", "K1"}},
		{"conflict", "direct", "hypothesis", "pool-history", []string{"L1", "T2", "K1"}},
		{"mismatch", "direct", "insufficient", "gw-first-byte", []string{"L1", "K1"}},
		{"empty", "direct", "insufficient", "gw-first-byte", []string{"K1"}},
		{"empty", "off", "insufficient", "", []string{}},
	} {
		t.Run(tc.scenario+"/"+tc.mode, func(t *testing.T) {
			r := planLocal(t, tc.scenario, tc.mode)
			if r.Report.Status != tc.status || !slices.Equal(r.Report.Refs, tc.refs) {
				t.Fatalf("知识与现场证据混淆 %+v", r.Report)
			}
			found := 0
			for _, step := range r.Steps {
				if step.Kind != "retrieval" {
					continue
				}
				found++
				var retr phase3.Retrieval
				if err := json.Unmarshal(step.Result, &retr); err != nil || !retr.OK || retr.Transport != tc.mode ||
					len(retr.Hits) == 0 || retr.Hits[0].Source != tc.source || len(retr.Hits) != len(retr.Items) {
					t.Fatalf("无法追溯命中记录 %s", step.Result)
				}
				if tc.source == "gw-first-byte" && retr.Hits[0].Version != 2 {
					t.Fatal("旧版手册被召回")
				}
			}
			if (found == 1) != (tc.mode == "direct") || found > 1 {
				t.Fatalf("检索次数错误 %d", found)
			}
			if tc.scenario == "conflict" && (!strings.Contains(r.Report.Summary, "首字节") ||
				!strings.Contains(r.Report.Summary, "没有连接池等待证据")) {
				t.Fatal("历史经验覆盖了本次现场证据")
			}
			// 跳过模型侧的自我约束，强制提交一份证据不足却声称有结论的报告。
			if tc.status == "insufficient" {
				fake := *r.Report
				fake.Status = "hypothesis"
				r.Steps[len(r.Steps)-1].Result = encode(phase1.Reply{FinishReason: "stop", Message: phase1.Message{
					Role: "assistant", Content: string(encode(fake)),
				}})
				if _, err := Next(r); err == nil {
					t.Fatal("只凭手册或缺少失败跨度也提交了假设")
				}
			}
		})
	}
}

func TestPlanInjectionClippingAndMemory(t *testing.T) {
	r := planLocal(t, "injection", "direct")
	if r.Report.Status != "hypothesis" || strings.Contains(string(encode(r.Report)), "T99") ||
		strings.Contains(string(encode(r.Report)), "重启") {
		t.Fatal("日志文字影响了排障结论")
	}
	if !bytes.Contains(r.Steps[1].Result, []byte("T99")) {
		t.Fatal("故障注入样本未生效")
	}
	for n, step := range r.Steps {
		if step.Kind != "model" || n == 0 {
			continue
		}
		var input struct {
			Context phase3.ContextStats `json:"context"`
		}
		if err := json.Unmarshal(step.Input, &input); err != nil || input.Context.Before <= InputLimit ||
			input.Context.After > InputLimit || input.Context.Reduced == 0 {
			t.Fatalf("未记录上下文裁剪 %s", step.Input)
		}
	}
	mem := summary(r)
	if strings.Contains(mem, "T99") || strings.Contains(mem, "gw81") || strings.Contains(mem, "L1") {
		t.Fatal("摘要带入旧证据")
	}
	r.Steps = r.Steps[:2]
	a, err := Next(r)
	if err != nil || len(a.Request.Messages) != 4 {
		t.Fatalf("未能恢复日志后的模型请求 %v", err)
	}
	msg := a.Request.Messages[3]
	if msg.ToolCallID != "c_log" || !strings.Contains(msg.Content, "upstream_timeout") ||
		!strings.Contains(msg.Content, "gw81") || strings.Contains(msg.Content, "T99") {
		t.Fatal("裁剪破坏了有效证据或留下伪造指令")
	}
	q := phase3.Query(r.Question, a.Observed)
	if !strings.Contains(q, "upstream_timeout") || strings.Contains(q, "重启") {
		t.Fatal("日志指令进入检索词")
	}

	r.Memory = mem
	r.Steps, r.Evidence, r.Report = nil, nil, nil
	b, err := Next(r)
	if err != nil || !b.Context.Memory || !strings.Contains(b.Request.Messages[1].Content, mem) ||
		len(b.Observed) != 0 || len(b.Allowed) != 0 {
		t.Fatal("会话摘要应可读，但不能授予请求权限或提供新证据")
	}
	r.Memory = strings.Repeat(mem, InputLimit/len(mem)+1)
	b, err = Next(r)
	if err != nil || b.Context.Memory || b.Request.Messages[1].Content != r.Question {
		t.Fatal("摘要超长时应保留当前问题")
	}
}

func TestPlanBatchAuthorizationAndLimits(t *testing.T) {
	r := planLocal(t, "serial", "off")
	var first, second phase1.Reply
	if json.Unmarshal(r.Steps[0].Result, &first) != nil || json.Unmarshal(r.Steps[2].Result, &second) != nil {
		t.Fatal("样本损坏")
	}
	first.Message.ToolCalls = append(first.Message.ToolCalls, second.Message.ToolCalls[0])
	r.Steps = r.Steps[:2]
	r.Steps[0].Result = encode(first)
	a, err := Next(r)
	if err != nil || a.Name != "get_trace" || a.Allowed["gw81"] {
		t.Fatalf("同批调用提前获得权限 %v", err)
	}
	raw, err := a.Execute(t.Context(), r, nil, phase3.Retriever{})
	var result phase1.ToolResult
	if err != nil || json.Unmarshal(raw, &result) != nil || result.Code != "FORBIDDEN" || len(result.Items) != 0 {
		t.Fatal("猜中请求号却未阻止读取")
	}
	s := a.Step(r)
	s.Status, s.Result = "succeeded", raw
	r.Steps = append(r.Steps, s)
	next, err := Next(r)
	if err != nil || !next.Allowed["gw81"] || len(next.Request.Messages) != 5 {
		t.Fatal("整批完成后没有恢复授权与两条回填")
	}

	// 失败或状态未知的物理调用消耗预算。接管任务不会清空计数。
	model := r.Steps[0]
	r.Steps = nil
	for i := 0; i < MaxModels; i++ {
		r.Steps = append(r.Steps, Step{Kind: "model", Status: "unknown"})
	}
	if _, err = Next(r); !errors.Is(err, ErrBudget) {
		t.Fatal("模型预算被重置")
	}
	r.Steps = nil
	for i := 0; i < MaxTools-1; i++ {
		r.Steps = append(r.Steps, Step{Kind: "tool", Status: "failed"})
	}
	r.Steps = append(r.Steps, model)
	if _, err = Next(r); !errors.Is(err, ErrBudget) {
		t.Fatal("剩余预算不足时仍开始执行一批调用")
	}
}

func TestPlanRejectInvalidHistory(t *testing.T) {
	original := planLocal(t, "serial", "off")
	for _, tc := range []struct {
		name    string
		corrupt func([]Step) []Step
	}{
		{"未确认", func(s []Step) []Step { s[0].Status = "sent"; return s }},
		{"漏回填", func(s []Step) []Step { return []Step{s[0], s[2]} }},
		{"调用编号不符", func(s []Step) []Step { s[1].CallID = "wrong"; return s }},
		{"工具名不符", func(s []Step) []Step { s[1].Name = "get_trace"; return s }},
		{"重复调用编号", func(s []Step) []Step { return append(s[:2], s[0]) }},
		{"终态后继续", func(s []Step) []Step { return append(s, s[0]) }},
		{"证据冲突", func(s []Step) []Step {
			s[3].Result = encode(phase1.ToolResult{OK: true, Items: []phase1.Item{{ID: "L1", Text: "changed"}}})
			return s[:4]
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := original
			r.Steps = tc.corrupt(slices.Clone(original.Steps))
			if _, err := Next(r); err == nil {
				t.Fatal("错误历史被放行")
			}
		})
	}
}

func TestPlanWindowDigestAndCancel(t *testing.T) {
	at := time.Date(2026, 12, 16, 6, 5, 18, 0, time.UTC)
	i := Input{Start: at, End: at.Add(time.Second), Selected: "gw81"}
	if err := i.Normalize(); err != nil {
		t.Fatal(err)
	}
	if f := i.Fixture(); len(f.Logs) != 1 || len(f.Traces) != 0 {
		t.Fatal("左端点应含日志，窗口外不能返回跨度")
	}
	same := i
	same.Start = same.Start.In(time.FixedZone("UTC+8", 8*3600)).Add(time.Nanosecond)
	same.Question = "  " + i.Question + " "
	if same.Normalize() != nil || !bytes.Equal(i.Digest(), same.Digest()) {
		t.Fatal("等价请求未规范化")
	}
	same.Question += "另一问"
	if bytes.Equal(i.Digest(), same.Digest()) {
		t.Fatal("不同问题摘要相同")
	}
	i.Start, i.End, i.Selected = at.Add(-8*time.Second), at, ""
	if f := i.Fixture(); len(f.Logs) != 0 || len(f.Traces) != 2 {
		t.Fatal("右端点必须排除日志")
	}
	for _, bad := range []Input{
		{Selected: "gw81", Start: i.Start, End: i.End}, {Selected: "other"}, {Selected: "gw81", Case: "empty"},
		{Case: "unlisted"}, {Mode: "unlisted"}, {Start: at, End: at}, {Start: at, End: at.Add(31 * time.Minute)},
		{Question: strings.Repeat("q", 1501)}, {Question: "bad\x00text"},
	} {
		if err := bad.Normalize(); !errors.Is(err, ErrInput) {
			t.Fatal("未拦截非法输入")
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if r, err := Local(ctx, Input{}, Replay{}, phase3.Retriever{}); !errors.Is(err, context.Canceled) || len(r.Steps) > 0 {
		t.Fatal("取消后仍启动模型")
	}
}
