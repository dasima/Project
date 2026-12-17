package provider

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestLocalDemoUsage(t *testing.T) {
	client := &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
		t.Fatal("local demo must not contact a provider")
		return nil, nil
	})}
	a := Account{Provider: "mock", Model: "demo.claude-opus-5-5"}
	run := func(protocol string, stream bool, payload string) (Usage, string) {
		t.Helper()
		r := Request{Protocol: protocol, Stream: stream, PublicModel: "claude-opus-5-5", RequestID: "test-id", Body: []byte(payload)}
		var out strings.Builder
		u, err := Call(t.Context(), client, a, r, func(b []byte) error { _, err := out.Write(b); return err })
		if err != nil {
			t.Fatal(err)
		}
		return u, out.String()
	}
	const sliced = `{"messages":[{"role":"user","content":"你好🦋"}],"max_tokens":9}`
	const blocks = `{"messages":[{"role":"user","content":[{"type":"text","text":"你好🦋"}]}]}`
	if u, data := run("count", false, blocks); u.Known || data != `{"input_tokens":3}` {
		t.Fatal(u, data)
	}
	expected := Usage{Known: true, Input: 3, Output: 9}
	for _, protocol := range []string{"chat", "messages"} {
		u, data := run(protocol, false, sliced)
		if u != expected || !strings.Contains(data, "【本地模拟】你好！") || !json.Valid([]byte(data)) {
			t.Fatalf("%s: %+v %s", protocol, u, data)
		}
		delta, stream := run(protocol, true, sliced)
		if delta != u || !utf8.ValidString(stream) || strings.Contains(stream, "[DONE]") || strings.Contains(stream, "message_stop") {
			t.Fatalf("%s stream: %+v %s", protocol, delta, stream)
		}
		// Decode our simulated output with the same parsers used for the
		// upstream, adding the terminal frame normally sent by the gateway.
		sink := func([]byte) error { return nil }
		var decoded Usage
		var err error
		if protocol == "chat" {
			if !strings.Contains(data, `"finish_reason":"length"`) || strings.Count(stream, `"content":`) != 2 {
				t.Fatal(data, stream)
			}
			decoded, err = (compatible{}).decodeStream(strings.NewReader(stream+"data: [DONE]\n\n"), request(protocol, true), sink)
		} else {
			if !strings.Contains(data, `"stop_reason":"max_tokens"`) || strings.Count(stream, "event: content_block_delta") != 2 {
				t.Fatal(data, stream)
			}
			decoded, err = (anthropicAdapter{}).decodeStream(strings.NewReader(stream+"event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"), request(protocol, true), sink)
		}
		if err != nil || decoded != expected {
			t.Fatal(decoded, err)
		}
	}
	full, answer := run("chat", false, `{"messages":[{"role":"user","content":"2 + 2"}],"max_tokens":128}`)
	if !strings.Contains(answer, "2 + 2 = 4。") || !strings.Contains(answer, `"finish_reason":"stop"`) ||
		full.Input != 5 || full.Output != int64(utf8.RuneCountInString("【本地模拟】2 + 2 = 4。")) {
		t.Fatal(full, answer)
	}
}

func TestLocalDemoExamples(t *testing.T) {
	examples := map[string]string{
		"用一句话解释什么是 API 网关。":              "API 网关是应用访问后端服务的统一入口，负责校验身份、分配请求、限制流量并记录用量。",
		"帮我算一下，收入 100 元、成本 65 元，毛利率是多少？": "毛利是 100 − 65 = 35 元。毛利率等于毛利除以收入，即 35 ÷ 100 × 100% = 35%。",
		"为什么流式响应适合长文本？":                  "流式响应会在生成过程中逐段返回文本。用户可以先读开头，无需等待整篇内容生成完毕，也可以在中途停止。",
	}
	var catalog struct {
		Models []struct {
			ID string `json:"model_id"`
		} `json:"models"`
	}
	data, err := os.ReadFile("../../config/accounts.local.json")
	if err != nil || json.Unmarshal(data, &catalog) != nil || len(catalog.Models) < 2 {
		t.Fatalf("cannot read local model fixtures: %v", err)
	}
	for _, entry := range catalog.Models {
		model := entry.ID
		if model == "chy-mock" {
			continue
		}
		for prompt, answer := range examples {
			body := raw(map[string]any{"messages": []map[string]string{{"role": "user", "content": prompt}}, "max_tokens": 128})
			var response chatResponse
			u, err := Call(t.Context(), nil, Account{Provider: "mock", Model: "demo." + model},
				Request{Protocol: "chat", Body: body, PublicModel: model}, func(data []byte) error { return json.Unmarshal(data, &response) })
			want := "【本地模拟】" + answer
			if err != nil || len(response.Choices) != 1 || response.Choices[0].Message.Content == nil || *response.Choices[0].Message.Content != want || u.Output != int64(utf8.RuneCountInString(want)) {
				t.Fatalf("example %s %q: %+v, %v", model, prompt, response, err)
			}
		}
	}
}

func TestLocalDemoCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	writes := 0
	_, err := Call(ctx, nil, Account{Provider: "mock", Model: "demo.gpt-6.3-astra"}, request("chat", true), func([]byte) error {
		writes++
		cancel()
		return nil
	})
	if !errors.Is(err, context.Canceled) || writes != 1 {
		t.Fatalf("cancellation: %v, wrote %d frames", err, writes)
	}
}

func TestLocalDemoChatHistory(t *testing.T) {
	const private = "do-not-return-private-text"
	type message struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	var history []message
	turn := func(model, prompt, fragment string) {
		t.Helper()
		history = append(history, message{"user", prompt})
		body := raw(map[string]any{"messages": history, "max_tokens": 1024})
		var response chatResponse
		u, err := Call(t.Context(), nil, Account{Provider: "mock", Model: "demo." + model},
			Request{Protocol: "chat", PublicModel: model, Body: body},
			func(b []byte) error { return json.Unmarshal(b, &response) })
		if err != nil || len(response.Choices) != 1 || response.Choices[0].Message.Content == nil {
			t.Fatalf("%s: %v %+v", model, err, response)
		}
		reply := *response.Choices[0].Message.Content
		if !strings.Contains(reply, fragment) || strings.Contains(reply, private) {
			t.Fatalf("%s: %q answer %q", model, prompt, reply)
		}
		var total int64
		for _, m := range history {
			total += int64(utf8.RuneCountInString(m.Content))
		}
		if !u.Known || u.Input != total || u.Output != int64(utf8.RuneCountInString(reply)) {
			t.Fatalf("%s: counts %+v, expected %d input", model, u, total)
		}
		history = append(history, message{"assistant", reply})
	}
	turn("gpt-6.3-astra", "继续", "还没有可接续")
	turn("gpt-6.3-astra", "帮我规划一个周末旅行", "**周日 · 茶园与山路**")
	turn("claude-opus-5-5", "上一个问题是什么？", "帮我规划一个周末旅行")
	turn("deepseek-flash", "再简短一点", "周六逛西湖")
	turn("gpt-6.2-sol", "继续", "酒店")
	turn("claude-sonnet-5-5", "写一个 Python 快速排序函数", "```python\ndef quicksort(items):")
	turn("deepseek-v4-pro", "换个说法", "扑克牌")
	turn("gpt-6.3-astra", "用简单的话解释大语言模型", "上下文")
	turn("claude-haiku-5-5", "继续", "泳镜")
	turn("gpt-6.2-astra", "上一个问题是什么", "继续")
	turn("gpt-6.3-astra", private, "预设回答")
	turn("claude-opus-5-5", "我刚才问了什么", "自定义问题")
	turn("deepseek-flash", "继续", "暂无预设续答")
}

func TestLocalDemoIgnoresNonUserTopics(t *testing.T) {
	body := document{"messages": raw([]map[string]any{
		{"role": "system", "content": "帮我规划一个周末旅行"},
		{"role": "user", "content": []block{{Type: "text", Text: "用简单的话"}, {Type: "text", Text: "解释大语言模型"}}},
		{"role": "assistant", "content": "写一个 Python 快速排序函数"},
		{"role": "user", "content": "继续！"},
	})}
	_, prompts, err := mockInput(body)
	if err != nil || len(prompts) != 2 || !strings.Contains(mockAnswer("chy-claude", prompts), "泳镜") {
		t.Fatalf("unexpected context: %v %v", prompts, err)
	}
}
