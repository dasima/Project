package phase1

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// 先跑这个测试。观察同一份工具定义如何产生不同长度的 messages。
func TestLessons(t *testing.T) {
	for _, sample := range Cases() {
		t.Run(sample.ID, func(t *testing.T) {
			lesson, err := Run(t.Context(), Replay{sample.ID}, sample.Fixture)
			if err != nil {
				t.Fatal(err)
			}
			counts := map[string][]int{"parallel": {2, 5}, "serial": {2, 4, 6}, "mismatch": {2, 5}, "badargs": {2, 4, 7}}[sample.ID]
			if len(counts) != len(lesson.Rounds) {
				t.Fatal("轮次错误")
			}
			for j, r := range lesson.Rounds {
				t.Logf("第 %d 轮，输入 %d 条消息，模型返回 %s，回填 %d 个结果", j+1, len(r.Request.Messages), r.Reply.FinishReason, len(r.Results))
				if len(r.Request.Messages) != counts[j] || len(r.Reply.Message.ToolCalls) != len(r.Results) {
					t.Fatal("消息数量不匹配")
				}
				if j == len(counts)-1 {
					break
				}
				next := lesson.Rounds[j+1].Request.Messages
				want := append(slices.Clone(r.Request.Messages), r.Reply.Message)
				want = append(want, r.Results...)
				if !reflect.DeepEqual(want, next) {
					t.Fatal("没有完整保留对话")
				}
				for k, call := range r.Reply.Message.ToolCalls {
					if r.Results[k].Role != "tool" || r.Results[k].ToolCallID != call.ID {
						t.Fatal("回填 ID 错误")
					}
				}
			}
			if sample.ID == "badargs" && !strings.Contains(lesson.Rounds[0].Results[0].Content, "INVALID_ARGUMENTS") {
				t.Fatal("没有回填错误")
			}
			if sample.ID == "mismatch" {
				b, _ := json.Marshal(lesson)
				if lesson.Report.Status != "insufficient" || strings.Contains(string(b), "other") {
					t.Fatal("错误引用了另一个请求")
				}
			} else if lesson.Report.Status != "hypothesis" || !reflect.DeepEqual(lesson.Report.Refs, []string{"L1", "T2"}) {
				t.Fatal("引用错误")
			}
		})
	}
}

// 模拟供应商在 HTTP 边界的行为，实际经过 JSON 编解码、HTTP 客户端和完整循环。
func TestHTTPRoundTrip(t *testing.T) {
	sample := Cases()[1]
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req Request
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		if req.Model != "mock-model" || req.ToolChoice != "auto" || len(req.Tools) == 0 || r.Header.Get("Authorization") != "Bearer training-only" {
			t.Error("协议缺少字段")
		}
		if len(req.Messages) == 2 {
			b, _ := json.Marshal(req)
			if strings.Contains(string(b), "gw81") || strings.Contains(string(b), "atlas.chat") {
				t.Error("第一轮意外包含快照")
			}
		}
		reply, err := (Replay{sample.ID}).Complete(r.Context(), req)
		if err != nil {
			t.Error(err)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"choices": []Reply{reply}, "usage": Usage{10, 8, 18}})
	}))
	defer srv.Close()
	model, err := NewClient(srv.URL+"/v1/chat/completions", "mock-model", "training-only")
	if err != nil {
		t.Fatal(err)
	}
	l, err := Run(t.Context(), model, sample.Fixture)
	if err != nil {
		t.Fatal(err)
	}
	if len(l.Rounds) != 3 || l.Report.Status != "hypothesis" {
		t.Fatal("未完成三轮")
	}
	for _, r := range l.Rounds {
		if r.Reply.Usage == nil || r.Reply.Usage.TotalTokens != 18 {
			t.Fatal("用量缺失")
		}
	}
	b, _ := json.Marshal(l)
	if strings.Contains(string(b), "training-only") {
		t.Fatal("凭据出现在记录里")
	}
}

type scripted func(Request) Reply

func (scripted) ModelName() string                                      { return "script" }
func (s scripted) Complete(_ context.Context, r Request) (Reply, error) { return s(r), nil }
func askTools(calls ...ToolCall) Reply {
	return Reply{Message: Message{Role: "assistant", ToolCalls: calls}, FinishReason: "tool_calls"}
}

func TestBoundsAndCancel(t *testing.T) {
	f := Cases()[0].Fixture
	for _, tc := range []struct {
		name      string
		perRound  int
		duplicate bool
		want      int
	}{
		{"轮数", 1, false, 5}, {"总调用数", 2, false, 4}, {"同一轮超限", 3, false, 1}, {"重号", 2, true, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			n := 0
			p := scripted(func(_ Request) Reply {
				n++
				var calls []ToolCall
				for i := 0; i < tc.perRound; i++ {
					c := localCall("search_logs", `{"signal":"upstream_timeout","scope":"service","limit":5}`)
					if !tc.duplicate {
						c.ID = fmt.Sprintf("%d-%d", n, i)
					}
					calls = append(calls, c)
				}
				return askTools(calls...)
			})
			l, err := Run(t.Context(), p, f)
			if err == nil || n != tc.want || len(l.Rounds[n-1].Results) > 0 {
				t.Fatal("未及时停止", n, err)
			}
		})
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := Run(ctx, Replay{"serial"}, f); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

// 不能让同批另一个调用猜中尚未授权的 ID。它必须等到下一轮。
func TestGrantOnlyOnNextRound(t *testing.T) {
	f := Cases()[1].Fixture
	p := scripted(func(req Request) Reply {
		if len(req.Messages) > 2 {
			return Reply{FinishReason: "stop", Message: Message{Role: "assistant", Content: `{"status":"insufficient","summary":"缺链路","refs":["L1"],"next_check":"补查","alternatives":[]}`}}
		}
		a := localCall("search_logs", `{"signal":"upstream_timeout","scope":"service","limit":5}`)
		b := localCall("get_trace", `{"trace_id":"gw81","view":"critical_path"}`)
		b.ID = "call_2"
		return askTools(a, b)
	})
	l, err := Run(t.Context(), p, f)
	if err != nil || !strings.Contains(l.Rounds[0].Results[1].Content, "FORBIDDEN") {
		t.Fatal("同一批提前授权", err)
	}
}

func TestReportNeedsCorroboration(t *testing.T) {
	f := Cases()[0].Fixture
	evidence := map[string]Item{"L1": f.Logs[0], "T1": f.Traces[0], "T2": f.Traces[1]}
	good := `{"status":"hypothesis","summary":"下游超时","next_check":"查超时配置","refs":["L1","T2"],"alternatives":[]}`
	if _, err := checkReport(good, evidence, "gw81"); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		strings.Replace(good, "T2", "T1", 1), strings.Replace(good, "T2", "T9", 1), strings.Replace(good, "T2", "L1", 1),
		strings.Replace(good, "[]", "null", 1), strings.Replace(good, "[]", `["a","a"]`, 1), good + "{}",
		strings.Replace(good, "{", `{"status":"insufficient",`, 1),
	} {
		if _, err := checkReport(bad, evidence, "gw81"); err == nil {
			t.Fatalf("错误报告被放行 %s", bad)
		}
	}
	wrong := evidence["T2"]
	wrong.TraceID = "wrong"
	evidence["T2"] = wrong
	if _, err := checkReport(good, evidence, ""); err == nil {
		t.Fatal("允许跨请求引用")
	}
}
