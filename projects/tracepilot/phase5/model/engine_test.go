package model

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgproto3"
	"github.com/jackc/pgx/v5/pgxpool"
	"tracepilot/phase1"
	"tracepilot/phase2"
	"tracepilot/phase6/access"
)

// 只模拟 access.Check 读取 service_grants 时的 PostgreSQL 报文。
// 使用 net.Pipe 的内存两端，既不监听端口，也不需要本机数据库。
func permissionFixture(t *testing.T) (*phase2.Store, *atomic.Bool) {
	t.Helper()
	t.Setenv("TP_OTLP_ENDPOINT", "")
	allowed := &atomic.Bool{}
	allowed.Store(true)
	cfg, err := pgxpool.ParseConfig("postgres://test@127.0.0.1:5432/test?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	cfg.MaxConns = 1
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
	cfg.ConnConfig.DialFunc = func(context.Context, string, string) (net.Conn, error) {
		client, db := net.Pipe()
		go func() {
			defer db.Close()
			backend := pgproto3.NewBackend(db, db)
			if _, err := backend.ReceiveStartupMessage(); err != nil {
				return
			}
			backend.Send(&pgproto3.AuthenticationOk{})
			backend.Send(&pgproto3.ParameterStatus{Name: "client_encoding", Value: "UTF8"})
			backend.Send(&pgproto3.ParameterStatus{Name: "standard_conforming_strings", Value: "on"})
			backend.Send(&pgproto3.ReadyForQuery{TxStatus: 'I'})
			if backend.Flush() != nil {
				return
			}
			for {
				msg, err := backend.Receive()
				if err != nil {
					return
				}
				if _, ok := msg.(*pgproto3.Terminate); ok {
					return
				}
				q, ok := msg.(*pgproto3.Query)
				if !ok {
					return
				}
				if strings.TrimSpace(q.String) == "" {
					backend.Send(&pgproto3.EmptyQueryResponse{})
				} else {
					for _, want := range []string{"service_grants", phase2.Workspace, phase2.Member, "revoked_at is null"} {
						if !strings.Contains(strings.ToLower(q.String), want) {
							t.Errorf("授权查询缺少 %s", want)
							return
						}
					}
					var fields []pgproto3.FieldDescription
					for _, name := range []string{"id", "name", "connector_ref"} {
						fields = append(fields, pgproto3.FieldDescription{Name: []byte(name), DataTypeOID: 25, DataTypeSize: -1})
					}
					backend.Send(&pgproto3.RowDescription{Fields: fields})
					count := 0
					if allowed.Load() {
						count = 1
						backend.Send(&pgproto3.DataRow{Values: [][]byte{[]byte(phase2.Service), []byte("gateway"), []byte("test")}})
					}
					backend.Send(&pgproto3.CommandComplete{CommandTag: []byte(fmt.Sprintf("SELECT %d", count))})
				}
				backend.Send(&pgproto3.ReadyForQuery{TxStatus: 'I'})
				if backend.Flush() != nil {
					return
				}
			}
		}()
		return client, nil
	}
	db, err := pgxpool.NewWithConfig(t.Context(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	store, err := phase2.Scoped(db, phase2.Workspace, phase2.Member, phase2.Service)
	if err != nil {
		t.Fatal(err)
	}
	return store, allowed
}

// 使用第一阶段真实的 Chat Completions HTTP 编解码。只替换最底层网络传输。
type wireFunc func(*http.Request) (*http.Response, error)

func (f wireFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func localAdapter(t *testing.T, respond func(phase1.Request) (int, any)) *Engine {
	t.Helper()
	const endpoint = "https://mock.invalid/v1/chat/completions"
	const key = "in-memory-only"
	model, err := phase1.NewClient(endpoint, "mock-chat", key)
	if err != nil {
		t.Fatal(err)
	}
	old := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = old })
	http.DefaultTransport = wireFunc(func(r *http.Request) (*http.Response, error) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			return nil, err
		}
		var req phase1.Request
		if json.Unmarshal(body, &req) != nil || r.URL.String() != endpoint || r.Method != "POST" || r.Header.Get("Authorization") != "Bearer "+key || bytes.Contains(body, []byte(key)) || req.ToolChoice != "auto" || req.Model != "mock-chat" {
			t.Error("请求协议有误或凭据混入正文")
			return nil, errors.New("bad request")
		}
		code, reply := respond(req)
		return &http.Response{StatusCode: code, Body: io.NopCloser(bytes.NewReader(pack(reply)))}, nil
	})
	return &Engine{Live: model, Endpoint: endpoint}
}
func frozen(t *testing.T, e *Engine, live bool) phase2.Run {
	t.Helper()
	p, err := e.Profile(live, "snapshot")
	if err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, 12, 16, 6, 0, 0, 0, time.UTC)
	return phase2.Run{ID: "run-test", Input: phase2.Input{Case: "timeout", Question: "网关 504，先查哪一段？", Mode: "off", Start: start, End: start.Add(10 * time.Minute)}, Model: p.Model, Version: p.Version, Profile: p}
}

func TestChatAdapterAcrossSteps(t *testing.T) {
	s, _ := permissionFixture(t)
	n := 0
	e := localAdapter(t, func(req phase1.Request) (int, any) {
		n++
		if len(req.Messages) != n*2 || bytes.Contains(req.Tools, []byte("search_knowledge")) {
			t.Fatal("历史长度错误，或检索关闭时仍声明知识工具")
		}
		reply := phase1.Reply{FinishReason: "tool_calls", Message: phase1.Message{Role: "assistant"}}
		switch n {
		case 1:
			if bytes.Contains(pack(req), []byte("gw81")) {
				t.Fatal("首轮不应包含现场快照")
			}
			reply.Message.ToolCalls = []phase1.ToolCall{{ID: "read-log", Type: "function", Function: phase1.Function{Name: "search_logs", Arguments: `{"signal":"upstream_timeout","scope":"service","limit":5}`}}}
		case 2:
			m := req.Messages[3]
			if m.Role != "tool" || m.ToolCallID != "read-log" || !strings.Contains(m.Content, "gw81") {
				t.Fatal("日志回填有误")
			}
			reply.Message.ToolCalls = []phase1.ToolCall{{ID: "read-trace", Type: "function", Function: phase1.Function{Name: "get_trace", Arguments: `{"trace_id":"gw81","view":"critical_path"}`}}}
		case 3:
			m := req.Messages[5]
			if m.Role != "tool" || m.ToolCallID != "read-trace" || !strings.Contains(m.Content, "DEADLINE_EXCEEDED") {
				t.Fatal("链路回填有误")
			}
			reply.FinishReason = "stop"
			reply.Message.Content = `{"status":"hypothesis","summary":"等待超时 contact@example.invalid","refs":["L1","T2"],"next_check":"核对剩余预算","alternatives":[]}`
		default:
			t.Fatal("意外重复调用")
		}
		return 200, map[string]any{"choices": []phase1.Reply{reply}, "usage": phase1.Usage{PromptTokens: 8, CompletionTokens: 5, TotalTokens: 13}}
	})
	run := frozen(t, e, true)
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	policy, err := e.Policy(ctx, s, run)
	if err != nil {
		t.Fatal(err)
	}
	for range 6 {
		a, err := phase2.NextWith(run, policy)
		if err != nil {
			t.Fatal(err)
		}
		if a.Final != nil {
			if n != 3 || len(run.Steps) != 5 || a.Final.Status != "hypothesis" || !slices.Equal(a.Final.Refs, []string{"L1", "T2"}) || !strings.Contains(a.Final.Summary, "已脱敏") {
				t.Fatalf("报告、轮次或脱敏不符 %+v", a.Final)
			}
			return
		}
		step := a.Step(run)
		step.Result, err = e.Execute(ctx, s, run, a)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(step.Result, []byte("contact@example.invalid")) || bytes.Contains(step.Result, []byte("in-memory-only")) {
			t.Fatal("步骤中泄露敏感信息")
		}
		if step.Kind == "model" {
			var reply phase1.Reply
			if json.Unmarshal(step.Result, &reply) != nil || reply.Usage == nil || reply.Usage.TotalTokens != 13 {
				t.Fatal("真实模型用量丢失")
			}
		}
		step.Status = "succeeded"
		run.Steps = append(run.Steps, step)
	}
	t.Fatal("模型未交付报告")
}

func TestFrozenProfileAndTools(t *testing.T) {
	s, _ := permissionFixture(t)
	e := &Engine{}
	if _, err := e.Profile(true, "snapshot"); !errors.Is(err, phase2.ErrInput) {
		t.Fatal("未设置模型却启用实测")
	}
	if _, err := e.Profile(false, "https://other.invalid"); !errors.Is(err, phase2.ErrInput) {
		t.Fatal("未知数据源未被拒绝")
	}
	r := frozen(t, e, false)
	for _, mode := range []string{"off", "direct", "mcp"} {
		r.Mode = mode
		p, err := e.Policy(t.Context(), s, r)
		if err != nil || bytes.Contains(p.Tools, []byte("search_knowledge")) != (mode != "off") || p.Prompt == "" {
			t.Fatalf("工具声明不符合模式 %s %v", mode, err)
		}
	}
	for _, change := range []func(*phase2.Run){
		func(r *phase2.Run) { r.Profile.MaxTools++ }, func(r *phase2.Run) { r.Profile.MaxModels++ }, func(r *phase2.Run) { r.Profile.InputLimit++ },
		func(r *phase2.Run) { r.Model = "other" }, func(r *phase2.Run) { r.Version = "old" }, func(r *phase2.Run) { r.Profile.Source = "monitor" }, func(r *phase2.Run) { r.Profile.Live = true },
	} {
		altered := frozen(t, e, false)
		change(&altered)
		if _, err := e.Policy(t.Context(), s, altered); !errors.Is(err, phase2.ErrConflict) {
			t.Fatal("恢复时接受了版本或预算漂移", err)
		}
	}
	if _, err := e.Policy(t.Context(), s, phase2.Run{}); !errors.Is(err, phase2.ErrInput) {
		t.Fatal("缺少冻结配置")
	}
	r.Steps = []phase2.Step{{Kind: "retrieval", Status: "succeeded", Result: json.RawMessage("{")}}
	if _, err := e.Policy(t.Context(), s, r); !errors.Is(err, phase2.ErrInput) {
		t.Fatal("恢复了损坏的检索结果")
	}
	e = localAdapter(t, func(phase1.Request) (int, any) { t.Fatal("校验版本时不应访问模型"); return 0, nil })
	r = frozen(t, e, true)
	e.Endpoint = "https://moved.invalid/v1/chat/completions"
	if _, err := e.Policy(t.Context(), s, r); !errors.Is(err, phase2.ErrConflict) {
		t.Fatal("跨端点继续了已有任务")
	}
}

func TestAccessAndToolFailures(t *testing.T) {
	s, allowed := permissionFixture(t)
	attempts := 0
	e := localAdapter(t, func(req phase1.Request) (int, any) {
		attempts++
		return 503, map[string]any{"error": "private-model-message"}
	})
	r := frozen(t, e, true)
	p, err := e.Policy(t.Context(), s, r)
	if err != nil {
		t.Fatal(err)
	}
	a, err := phase2.NextWith(r, p)
	if err != nil {
		t.Fatal(err)
	}
	allowed.Store(false)
	if _, err = e.Execute(t.Context(), s, r, a); !errors.Is(err, access.Denied) || attempts != 0 {
		t.Fatal("撤权后仍调用模型", attempts, err)
	}
	allowed.Store(true)
	if data, err := e.Execute(t.Context(), s, r, a); err == nil || strings.Contains(err.Error(), "private-model-message") || len(data) != 0 || attempts != 1 {
		t.Fatal("模型失败后重复调用、静默降级或暴露敏感内容", attempts, err)
	}
	r = frozen(t, &Engine{}, false)
	args := phase1.ToolCall{ID: "test", Type: "function", Function: phase1.Function{Name: "get_trace", Arguments: `{"trace_id":"gw81","view":"critical_path"}`}}
	a = phase2.Action{Kind: "tool", Name: "get_trace", Call: args}
	if got, err := e.Execute(t.Context(), s, r, a); err != nil || !bytes.Contains(got, []byte("FORBIDDEN")) {
		t.Fatal("允许读取未授权的请求", err)
	}
	a.Allowed = map[string]bool{"gw81": true}
	r.End = r.Start.Add(time.Second)
	if _, err := e.Execute(t.Context(), s, r, a); err == nil {
		t.Fatal("右端点的跨度进入了时间窗")
	}
	r.Mode = "direct"
	a.Kind = "retrieval"
	a.Call.Function.Arguments = `{"topic":"latency","document_type":"all","top_k":6}`
	if got, err := e.Execute(t.Context(), s, r, a); err != nil || !bytes.Contains(got, []byte("INVALID_ARGUMENTS")) {
		t.Fatal("非法知识参数没有被拒绝", err)
	}
}

func TestUntrustedToolCalls(t *testing.T) {
	s, _ := permissionFixture(t)
	for _, tc := range []struct{ name, kind, args string }{
		{"search_knowledge", "function", `{"topic":"latency","document_type":"all","top_k":1}`},
		{"restart_service", "function", `{}`},
		{"search_logs", "code", `{}`},
		{"search_logs", "function", `{"signal":"error","scope":"service","limit":4,"token":"sk-exampleabcdefgh"}`},
	} {
		t.Run(tc.name+"-"+tc.kind, func(t *testing.T) {
			e := localAdapter(t, func(phase1.Request) (int, any) {
				reply := phase1.Reply{FinishReason: "tool_calls", Message: phase1.Message{Role: "assistant", ToolCalls: []phase1.ToolCall{{ID: "bad", Type: tc.kind, Function: phase1.Function{Name: tc.name, Arguments: tc.args}}}}}
				return 200, map[string]any{"choices": []phase1.Reply{reply}}
			})
			r := frozen(t, e, true)
			p, err := e.Policy(t.Context(), s, r)
			if err != nil {
				t.Fatal(err)
			}
			a, err := phase2.NextWith(r, p)
			if err != nil {
				t.Fatal(err)
			}
			if got, err := e.Execute(t.Context(), s, r, a); err == nil || len(got) > 0 || strings.Contains(err.Error(), "sk-example") {
				t.Fatal("不可信工具请求被接受或暴露敏感参数")
			}
		})
	}
}

func TestEvidenceRules(t *testing.T) {
	for scenario, play := range samples {
		if scenario == "empty" {
			continue
		}
		evidence := map[string]phase1.Item{
			"L1": {ID: "L1", TraceID: "gw81", Text: play.Log}, "T1": {ID: "T1", TraceID: "gw81", Text: "span=router.select status=OK"},
			"T2": {ID: "T2", TraceID: "gw81", Text: play.Span}, "K1": {ID: "K1", Text: "旧故障"},
		}
		report := phase1.Report{Status: "hypothesis", Summary: play.Summary, NextCheck: play.Next, Alternatives: []string{}}
		report.Refs = []string{"L1", "T2", "K1"}
		if _, err := verify(string(pack(report)), evidence, ""); err != nil {
			t.Fatal("未接受同请求现场证据", scenario, err)
		}
		for _, refs := range [][]string{{"L1", "K1"}, {"L1", "T1"}, {"L1", "T2", "K9"}, {"L1", "T2", "T2"}, {"K1"}} {
			report.Refs = refs
			if _, err := verify(string(pack(report)), evidence, ""); err == nil {
				t.Fatal("错误引用未拒绝", scenario, refs)
			}
		}
		report.Refs = []string{"L1", "T2"}
		wrong := evidence["T2"]
		wrong.TraceID = "elsewhere"
		evidence["T2"] = wrong
		if _, err := verify(string(pack(report)), evidence, ""); err == nil {
			t.Fatal("跨请求证据未拒绝", scenario)
		}
		report.Status = "insufficient"
		report.Refs = []string{"K1"}
		if _, err := verify(string(pack(report)), evidence, ""); err != nil {
			t.Fatal("证据不足时可以保留核查建议", err)
		}
	}
}

// 用同一条 NextWith 恢复路径跑五种快照，验证没有知识工具也能查证和交付。
func TestSnapshotDecisionsWithoutKnowledge(t *testing.T) {
	s, _ := permissionFixture(t)
	e := &Engine{}
	for _, scenario := range []string{"timeout", "pool", "rate", "release", "empty"} {
		t.Run(scenario, func(t *testing.T) {
			r := frozen(t, e, false)
			r.Case = scenario
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			policy, err := e.Policy(ctx, s, r)
			if err != nil {
				t.Fatal(err)
			}
			for range 10 {
				a, err := phase2.NextWith(r, policy)
				if err != nil {
					t.Fatal(err)
				}
				if a.Final != nil {
					if scenario == "empty" {
						if a.Final.Status != "insufficient" || len(a.Final.Refs) != 0 {
							t.Fatal("无数据时不应下结论", a.Final)
						}
					} else {
						if a.Final.Status != "hypothesis" || !slices.Contains(a.Final.Refs, "L1") || !slices.Contains(a.Final.Refs, "T2") || !slices.Contains(a.Final.Refs, "M1") {
							t.Fatal("缺少同一请求的关键证据", a.Final)
						}
						if slices.Contains(a.Final.Refs, "C1") != (scenario == "release") {
							t.Fatal("错误引用发布记录", a.Final)
						}
					}
					return
				}
				if a.Kind == "retrieval" {
					t.Fatal("关闭知识库时仍然发起检索")
				}
				step := a.Step(r)
				step.Result, err = e.Execute(ctx, s, r, a)
				if err != nil {
					t.Fatal(err)
				}
				step.Status = "succeeded"
				r.Steps = append(r.Steps, step)
			}
			t.Fatal("预算内未交付报告")
		})
	}
}
