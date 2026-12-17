package phase1

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func exampleRequest() Request {
	return Request{
		Messages: []Message{{Role: "user", Content: "为什么返回 504？"}},
		Tools:    json.RawMessage(`[{"type":"function","function":{"name":"get_logs","parameters":{"type":"object"}}}]`),
	}
}

// 用本机 HTTP 服务器观察两轮原生工具调用的实际 JSON，不需要账号或联网。
func TestClientToolRoundTrip(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, err := io.ReadAll(r.Body)
		var req Request
		if err != nil || json.Unmarshal(b, &req) != nil || req.Model != "my-model" || req.ToolChoice != "auto" ||
			len(req.Tools) == 0 || bytes.Contains(b, []byte("mock-key")) || r.Header.Get("Authorization") != "Bearer mock-key" ||
			r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" || r.URL.Path != "/v1/chat/completions" {
			t.Error("请求体、鉴权或 HTTP 方法不符合约定")
			w.WriteHeader(400)
			return
		}
		if len(req.Messages) == 1 {
			fmt.Fprint(w, `{"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"get_logs","arguments":"{}"}}]}}],"usage":{"prompt_tokens":24,"completion_tokens":6,"total_tokens":30}}`)
			return
		}
		if len(req.Messages) != 3 || len(req.Messages[1].ToolCalls) != 1 || req.Messages[1].ToolCalls[0].ID != "c1" || req.Messages[2].Role != "tool" || req.Messages[2].ToolCallID != "c1" {
			t.Error("第二轮缺少原始工具请求或对应的回填消息")
		}
		fmt.Fprint(w, `{"choices":[{"finish_reason":"stop","message":{"role":"assistant","content":"上游超时。"}}]}`)
	}))
	defer srv.Close()
	c, err := NewClient(srv.URL+"/v1/chat/completions", "my-model", "mock-key")
	if err != nil || c.ModelName() != "my-model" {
		t.Fatal("模型配置错误", err)
	}
	req := exampleRequest()
	first, err := c.Complete(t.Context(), req)
	if err != nil || first.FinishReason != "tool_calls" || len(first.Message.ToolCalls) != 1 || first.Message.ToolCalls[0].Function.Arguments != "{}" || first.Usage == nil || first.Usage.TotalTokens != 30 {
		t.Fatalf("工具请求解析失败 %+v %v", first, err)
	}
	req.Messages = append(req.Messages, first.Message, Message{Role: "tool", ToolCallID: "c1", Content: "upstream_timeout"})
	req.Model = "ignored"
	last, err := c.Complete(t.Context(), req)
	if err != nil || last.FinishReason != "stop" || last.Message.Content != "上游超时。" || last.Usage != nil {
		t.Fatalf("最终答复解析失败 %+v %v", last, err)
	}
}

func TestClientInvalidResponses(t *testing.T) {
	const choice = `{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}`
	const valid = `{"choices":[` + choice + `]}`
	for _, body := range []string{
		`{"choices":[]}`, `{"choices":[` + choice + `,` + choice + `]}`,
		strings.Replace(valid, "assistant", "user", 1),
		strings.Replace(valid, `"content":"ok"`, `"refusal":"private","content":null`, 1),
		strings.Replace(valid, "stop", "length", 1), strings.Replace(valid, "stop", "tool_calls", 1),
		strings.Replace(valid, "stop", "content_filter", 1),
		`{"choices":[` + choice + `],"usage":{"total_tokens":-1}}`,
		`{"choices":[` + choice + `],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":4}}`,
	} {
		if _, err := decodeReply([]byte(body)); err == nil || strings.Contains(err.Error(), "private") {
			t.Errorf("未安全拒绝无效结果 %s", body)
		}
	}
}

func TestClientBoundaries(t *testing.T) {
	for _, u := range []string{"http://example.org/v1/chat/completions", "https://me:secret@example.org/v1/chat/completions", "https://example.org/v1/chat/completions?key=secret", "https://example.org/v1"} {
		if _, err := NewClient(u, "example", ""); err == nil || strings.Contains(err.Error(), "secret") {
			t.Error("未拒绝无效地址或泄露了凭据")
		}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch strings.Split(r.URL.Path, "/")[1] {
		case "redirect":
			http.Redirect(w, r, "/target/chat/completions", http.StatusTemporaryRedirect)
		case "limit":
			http.Error(w, "secret", 429)
		case "huge":
			fmt.Fprint(w, strings.Repeat("x", 257<<10))
		case "slow":
			time.Sleep(80 * time.Millisecond)
		default:
			t.Error("不应访问这个地址")
		}
	}))
	defer srv.Close()
	for _, path := range []string{"redirect", "limit", "huge", "slow"} {
		c, err := NewClient(srv.URL+"/"+path+"/chat/completions", "m", "secret")
		if err != nil {
			t.Fatal(err)
		}
		if path == "slow" {
			c.httpClient.Timeout = 20 * time.Millisecond
		}
		_, err = c.Complete(t.Context(), exampleRequest())
		if err == nil || strings.Contains(err.Error(), "secret") || (path == "slow" && !errors.Is(err, context.DeadlineExceeded)) {
			t.Errorf("未正确处理 %s %v", path, err)
		}
	}
}
