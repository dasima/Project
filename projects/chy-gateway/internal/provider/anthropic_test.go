package provider

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
)

const (
	claudeMessage = `{"id":"msg_a","type":"message","role":"assistant","model":"upstream","content":[{"type":"text","text":"one"},{"type":"text","text":"two"}],"stop_reason":"end_turn","usage":{"input_tokens":3,"cache_creation_input_tokens":4,"cache_read_input_tokens":5,"output_tokens":6}}`
	toolBody      = `{"messages":[{"role":"user","content":[{"type":"text","text":"hello"}]}],"tools":[{"name":"example","input_schema":{"type":"object"}}],"max_tokens":200}`
	toolReply     = `{"type":"tool_use","id":"toolu_A","name":"example","input":{"x":1}}`
)

func TestAnthropicChatConversion(t *testing.T) {
	r := request("chat", false)
	r.Body = []byte(`{"n":1,"stream_options":{},"messages":[{"role":"system","content":"a"},{"role":"system","content":"b"},{"role":"user","content":"hello"}],"max_tokens":10}`)
	client := fixture(t, claudeMessage, func(req *http.Request, b document) {
		if req.URL.String() != "https://api.anthropic.com/v1/messages" || req.Header.Get("x-api-key") != "test-credential" || req.Header.Get("Authorization") != "" || req.Header.Get("anthropic-version") != "2023-06-01" {
			t.Fatal("wrong Messages authentication or path")
		}
		if string(b["system"]) != `"a\n\nb"` || string(b["messages"]) != `[{"role":"user","content":"hello"}]` || b["n"] != nil || b["stream_options"] != nil {
			t.Fatalf("incorrect conversion %s", b)
		}
	})
	u, out, err := execute(client, "anthropic", r)
	if err != nil || u != (Usage{12, 6, true}) || !strings.Contains(out, `"content":"onetwo"`) || !strings.Contains(out, `"finish_reason":"stop"`) {
		t.Fatalf("%+v %v %s", u, err, out)
	}
	for _, msgs := range []string{`[{"role":"assistant","content":"answer"}]`, `[{"role":"user","content":"u"},{"role":"system","content":"late"}]`, `[{"role":"tool","content":"x"}]`, `[]`} {
		r.Body = []byte(`{"messages":` + msgs + `}`)
		if _, _, err := execute(client, "anthropic", r); !errors.Is(err, ErrInvalidRequest) {
			t.Fatal(err)
		}
	}
}

func TestAnthropicToolsAndTokenCount(t *testing.T) {
	for _, protocol := range []string{"messages", "count"} {
		r := request(protocol, false)
		r.Body = []byte(toolBody)
		r.Beta = "example-2025-02-11, other-2025-02-11"
		result := strings.Replace(strings.Replace(claudeMessage, `{"type":"text","text":"one"}`, toolReply, 1), "end_turn", "tool_use", 1)
		if protocol == "count" {
			result = `{"input_tokens":93,"debug":"private"}`
		}
		client := fixture(t, result, func(req *http.Request, b document) {
			path := "/v1/messages"
			if protocol == "count" {
				path += "/count_tokens"
				if b["stream"] != nil {
					t.Fatal("unexpected stream key")
				}
			}
			if req.URL.Path != path || req.Header.Get("anthropic-beta") != r.Beta || string(b["tools"]) != `[{"name":"example","input_schema":{"type":"object"}}]` {
				t.Fatal("invalid native request")
			}
		})
		u, out, err := execute(client, "anthropic", r)
		if err != nil {
			t.Fatal(err)
		}
		if protocol == "count" {
			if u.Known || out != `{"input_tokens":93}` {
				t.Fatalf("%+v %s", u, out)
			}
		} else if u != (Usage{12, 6, true}) || !strings.Contains(out, toolReply) || !strings.Contains(out, `"model":"public"`) || strings.Contains(out, "upstream") {
			t.Fatalf("%+v %s", u, out)
		}
	}
}

func frame(data string) string {
	var event struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal([]byte(data), &event); err != nil {
		panic(err)
	}
	return "event: " + event.Type + "\ndata: " + data + "\n\n"
}

var (
	start        = frame(`{"type":"message_start","message":{"type":"message","model":"upstream","role":"assistant","usage":{"input_tokens":3,"cache_creation_input_tokens":4,"cache_read_input_tokens":5,"output_tokens":1}}}`)
	textStart    = frame(`{"type":"content_block_start","index":0,"content_block":{"type":"text","text":"a"}}`)
	textDelta    = frame(`{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"b"}}`)
	blockStop    = frame(`{"type":"content_block_stop","index":0}`)
	messageDelta = frame(`{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":3,"output_tokens":6}}`)
	messageStop  = frame(`{"type":"message_stop"}`)
	ping         = frame(`{"type":"ping"}`)
)

func TestAnthropicStreaming(t *testing.T) {
	toolStart := frame(`{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_A","name":"example","input":{}}}`)
	toolDelta := frame(`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"x\":1}"}}`)
	for _, tc := range []struct {
		protocol, events string
		expected         []string
	}{
		{"messages", start + ping + toolStart + toolDelta + blockStop + strings.Replace(messageDelta, "end_turn", "tool_use", 1) + messageStop, []string{"event: message_start", `"model":"public"`, "toolu_A", `"partial_json":"{\"x\":1}"`, "event: message_delta", "event: ping"}},
		{"chat", start + ping + textStart + textDelta + blockStop + messageDelta + messageStop, []string{`"role":"assistant"`, `"content":"a"`, `"content":"b"`, `"finish_reason":"stop"`, `"total_tokens":18`}},
		{"chat", start + strings.Replace(messageDelta, `"input_tokens":3,`, "", 1) + messageStop, []string{`"total_tokens":18`}},
	} {
		u, out, err := execute(fixture(t, tc.events, nil), "anthropic", request(tc.protocol, true))
		if err != nil || u != (Usage{12, 6, true}) || strings.Contains(out, "message_stop") || strings.Contains(out, "[DONE]") || strings.Contains(out, "upstream") {
			t.Fatalf("%+v %v %s", u, err, out)
		}
		for _, part := range tc.expected {
			if !strings.Contains(out, part) {
				t.Fatalf("missing %q in %s", part, out)
			}
		}
	}
}

func TestAnthropicFailures(t *testing.T) {
	for _, tc := range []struct {
		name, data string
		stream     bool
		want       error
	}{
		{"negative-cache", strings.Replace(claudeMessage, `"cache_read_input_tokens":5`, `"cache_read_input_tokens":-1`, 1), false, ErrUsage},
		{"overflow-cache", strings.Replace(claudeMessage, `"cache_read_input_tokens":5`, `"cache_read_input_tokens":9007199254740991`, 1), false, ErrUsage},
		{"no-usage", messageStop, true, ErrUsage},
		{"finish-before-block-stop", start + textStart + messageDelta + messageStop, true, ErrProtocol},
		{"delta-before-start", textDelta + messageStop, true, ErrProtocol},
		{"missing-block-start", start + textDelta + messageStop, true, ErrProtocol},
		{"changed-event-name", strings.Replace(start, "event: message_start", "event: ping", 1), true, ErrProtocol},
		{"missing-marker", start + messageDelta, true, ErrProtocol},
		{"error-event", start + frame(`{"type":"error","error":{"message":"hidden"}}`), true, ErrUpstream},
		{"duplicate-start", start + start, true, ErrProtocol},
		{"bad-usage", start + strings.Replace(messageDelta, `"output_tokens":6`, `"output_tokens":-1`, 1) + messageStop, true, ErrUsage},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, out, err := execute(fixture(t, tc.data, nil), "anthropic", request("messages", tc.stream))
			if !errors.Is(err, tc.want) || strings.Contains(out, "hidden") {
				t.Fatalf("%v %s", err, out)
			}
		})
	}
}
