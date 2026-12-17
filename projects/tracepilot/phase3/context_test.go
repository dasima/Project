package phase3

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"tracepilot/phase1"
)

// 让诊断字段出现在长段噪声之后。若简化逻辑只做头部截断，这个测试就会失败。
func longHistory(t *testing.T) phase1.Request {
	t.Helper()
	f := phase1.Cases()[0].Fixture
	req := phase1.Request{Model: "test", ToolChoice: "auto", Tools: json.RawMessage(`[]`), Messages: []phase1.Message{{Role: "system", Content: "只读"}, {Role: "user", Content: f.Question}}}
	noise := strings.Repeat("无关字段", 500) + " "
	add := func(id, name string, item phase1.Item) {
		call := phase1.ToolCall{ID: id, Type: "function", Function: phase1.Function{Name: name, Arguments: "{}"}}
		data, err := json.Marshal(phase1.ToolResult{OK: true, Items: []phase1.Item{item}})
		if err != nil {
			t.Fatal(err)
		}
		req.Messages = append(req.Messages, phase1.Message{Role: "assistant", ToolCalls: []phase1.ToolCall{call}}, phase1.Message{Role: "tool", ToolCallID: id, Content: string(data)})
	}
	f.Logs[0].Text = noise + f.Logs[0].Text
	f.Traces[1].Text = noise + f.Traces[1].Text
	add("logs-1", "search_logs", f.Logs[0])
	add("trace-1", "get_trace", f.Traces[1])
	add("doc-1", "search_knowledge", phase1.Item{ID: "K1", Text: "[gw-first-byte@v2#0] 网关手册 · 首字节 | " + noise})
	return req
}

func encodedLen(t *testing.T, r phase1.Request) int {
	t.Helper()
	b, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	return len(b)
}

func TestPackKeepsEvidenceAndCalls(t *testing.T) {
	req := longHistory(t)
	old := longHistory(t)
	memory := "历史上有连接池故障"
	full, fs, err := Pack(req, memory, 1<<20)
	if err != nil || !fs.Memory || fs.Reduced != 0 || fs.Before != fs.After || fs.After != encodedLen(t, full) || !strings.Contains(full.Messages[1].Content, memory) {
		t.Fatal("预算充足时摘要或统计异常", fs, err)
	}
	// 减少一个字节就能触发裁剪，无需紧耦合某个模板的具体长度。
	next, s, err := Pack(req, memory, fs.Before-1)
	if err != nil || !s.Memory || s.Before != fs.Before || s.After != encodedLen(t, next) || s.After > s.Limit || s.After >= s.Before || s.Reduced != 3 {
		t.Fatal("裁剪结果异常", s, err)
	}
	t.Logf("上下文从 %d 字节缩到 %d 字节，简化 %d 条证据", s.Before, s.After, s.Reduced)
	if !reflect.DeepEqual(old, req) {
		t.Fatal("原始回放被改写")
	}
	if len(next.Messages) != len(req.Messages) || !reflect.DeepEqual(next.Messages[:2], full.Messages[:2]) {
		t.Fatal("消息缺失或问题变化")
	}
	want := map[string][]string{
		"L1": {"provider=atlas", "upstream_timeout", "phase=first_byte", "elapsed_ms=8001", "status=504"},
		"T2": {"span=atlas.chat", "duration_ms=8001", "status=DEADLINE_EXCEEDED", "first_byte=false"},
		"K1": {"[gw-first-byte@v2#0]", "首字节"},
	}
	for i := 2; i < len(next.Messages); i += 2 {
		a, b := next.Messages[i], next.Messages[i+1]
		if !reflect.DeepEqual(a, req.Messages[i]) || b.Role != "tool" || b.ToolCallID != a.ToolCalls[0].ID {
			t.Fatal("调用编号错配")
		}
		var before, after phase1.ToolResult
		if json.Unmarshal([]byte(req.Messages[i+1].Content), &before) != nil || json.Unmarshal([]byte(b.Content), &after) != nil || !after.OK || !after.Truncated || len(after.Items) != 1 {
			t.Fatalf("回填协议损坏 %s", b.Content)
		}
		oldItem, newItem := before.Items[0], after.Items[0]
		if oldItem.ID != newItem.ID || oldItem.TraceID != newItem.TraceID || oldItem.At != newItem.At || len(newItem.Text) >= len(oldItem.Text) {
			t.Fatalf("时间、请求号或证据编号变化 %+v", newItem)
		}
		for _, field := range want[oldItem.ID] {
			if !strings.Contains(newItem.Text, field) {
				t.Fatalf("关键字段 %s 被丢弃 %s", field, newItem.Text)
			}
		}
	}
}

func TestPackDropsMemoryBeforeBreakingProtocol(t *testing.T) {
	req := longHistory(t)
	req.Messages = req.Messages[:2]
	exact := encodedLen(t, req)
	got, s, err := Pack(req, "旧问题的核查建议", exact)
	if err != nil || s.Memory || s.After != exact || s.Before <= s.After || !reflect.DeepEqual(req, got) {
		t.Fatalf("摘要未正确移除 %+v %v", s, err)
	}
	if _, _, err := Pack(req, "", exact-1); err == nil {
		t.Fatal("无法容纳问题仍被放行")
	}
	if _, _, err := Pack(phase1.Request{}, "", exact); err == nil {
		t.Fatal("缺失问题仍被放行")
	}
	req = longHistory(t)
	req.Messages[3].Content = "not json"
	if _, _, err := Pack(req, "", 1000); err == nil {
		t.Fatal("无法解析工具结果时仍继续裁剪")
	}
}

func TestPackBudgetCountsDistinctItems(t *testing.T) {
	req := longHistory(t)
	// 只给一条 K 证据留空间。要经过三轮裁剪，同一条证据只计一次。
	req.Messages = append(req.Messages[:2:2], req.Messages[6:]...)
	limit := encodedLen(t, phase1.Request{Model: req.Model, ToolChoice: req.ToolChoice, Tools: req.Tools, Messages: req.Messages[:3]}) + 450
	got, stats, err := Pack(req, "", limit)
	if err != nil || stats.Reduced != 1 || stats.After > limit {
		t.Fatalf("重复裁剪计数或预算错误 %v %+v", err, stats)
	}
	var data phase1.ToolResult
	if json.Unmarshal([]byte(got.Messages[3].Content), &data) != nil || len(data.Items) != 1 || !strings.HasPrefix(data.Items[0].Text, "[gw-first-byte@v2#0]") {
		t.Fatal("多次裁剪后丢失版本")
	}
	req.Tools = json.RawMessage(`[invalid`)
	if _, _, err := Pack(req, "", limit); err == nil {
		t.Fatal("格式错误的工具声明被视为 0 字节")
	}
}
