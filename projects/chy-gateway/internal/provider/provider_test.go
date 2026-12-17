package provider

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (rt roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return rt(r) }

const (
	payload    = `{"model":"public","messages":[{"role":"user","content":"hello"}],"max_tokens":20}`
	chatResult = `{"id":"vendor-id","model":"upstream","choices":[{"message":{"role":"assistant","content":"hi","reasoning_content":"private"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}`
	finish     = "data: {\"choices\":[{\"index\":0,\r\ndata: \"delta\":{\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\r\n\r\n"
	usage      = "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2,\"total_tokens\":5}}\n\n"
	end        = "data: [DONE]\n\n"
)

func account(provider string) Account {
	return Account{Provider: provider, Model: "upstream", Key: "test-credential"}
}
func request(protocol string, stream bool) Request {
	return Request{Protocol: protocol, Stream: stream, Body: []byte(payload), RequestID: "proxy-id", PublicModel: "public"}
}

func fixture(t *testing.T, data string, check func(*http.Request, document)) *http.Client {
	t.Helper()
	return &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		var body document
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if r.Method != "POST" || r.Header.Get("Content-Type") != "application/json" || string(body["model"]) != `"upstream"` {
			t.Fatalf("invalid upstream request for %v", r.URL)
		}
		if check != nil {
			check(r, body)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(data))}, nil
	})}
}

func execute(client *http.Client, source string, r Request) (Usage, string, error) {
	var out strings.Builder
	u, err := Call(context.Background(), client, account(source), r, func(b []byte) error {
		_, err := out.Write(b)
		return err
	})
	return u, out.String(), err
}

func TestChatProviders(t *testing.T) {
	endpoints := map[string]string{
		"openai":   "https://api.openai.com/v1/chat/completions",
		"deepseek": "https://api.deepseek.com/chat/completions",
		"qwen":     "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
		"minimax":  "https://api.minimax.cn/v1/chat/completions",
		"xai":      "https://api.x.ai/v1/chat/completions",
	}
	if len(ProductionProviders()) != len(endpoints)+1 {
		t.Fatal("update adapter coverage when changing the set of production providers")
	}
	for _, src := range ProductionProviders() {
		if src == "anthropic" {
			continue // Native conversion is covered separately in anthropic_test.go.
		}
		t.Run(src, func(t *testing.T) {
			for _, stream := range []bool{false, true} {
				data := chatResult
				if stream {
					data = ": keepalive\r\n\r\ndata: {\"choices\":[{\"delta\":{\"reasoning_content\":\"private\"}}]}\n\n" + finish + usage + end + end
				}
				client := fixture(t, data, func(r *http.Request, b document) {
					limit, unused := "max_tokens", "max_completion_tokens"
					if src == "openai" || src == "minimax" {
						limit, unused = unused, limit
					}
					if r.URL.String() != endpoints[src] || r.Header.Get("Authorization") != "Bearer test-credential" || r.Header.Get("x-api-key") != "" || string(b[limit]) != "20" || b[unused] != nil || b["n"] != nil {
						t.Fatal("incorrect upstream, credentials or output limit")
					}
					if src == "deepseek" && string(b["thinking"]) != `{"type":"disabled"}` {
						t.Fatal("DeepSeek text mode missing")
					}
					if !stream && b["stream_options"] != nil {
						t.Fatal("stream_options set for a nonstreaming request")
					}
					if stream && (r.Header.Get("Accept") != "text/event-stream" || string(b["stream_options"]) != `{"include_usage":true}` || string(b["stream"]) != "true") {
						t.Fatal("missing streaming usage option")
					}
				})
				req := request("chat", stream)
				req.Body = []byte(strings.Replace(payload, `"max_tokens"`, `"n":1,"max_tokens"`, 1))
				u, out, err := execute(client, src, req)
				if err != nil || u != (Usage{3, 2, true}) {
					t.Fatalf("stream=%t usage=%+v err=%v", stream, u, err)
				}
				for _, v := range []string{"vendor-id", "upstream", "test-credential", "private", "[DONE]"} {
					if strings.Contains(out, v) {
						t.Fatalf("unexpected %q in %s", v, out)
					}
				}
				for _, v := range []string{"proxy-id", "public", `"content":"hi"`, `"total_tokens":5`} {
					if !strings.Contains(out, v) {
						t.Fatalf("missing %q in %s", v, out)
					}
				}
				if stream && strings.Count(out, "data: ") != 2 {
					t.Fatal(out)
				}
				if !stream && !json.Valid([]byte(out)) {
					t.Fatal(out)
				}
			}
		})
	}
}

func TestChatFailures(t *testing.T) {
	for _, tc := range []struct {
		name, data string
		stream     bool
		want       error
		known      bool
	}{
		{"wrong-total", strings.Replace(chatResult, `"total_tokens":5`, `"total_tokens":0`, 1), false, ErrUsage, false},
		{"negative", strings.Replace(chatResult, `"prompt_tokens":3`, `"prompt_tokens":-1`, 1), false, ErrUsage, false},
		{"invalid-json", "garbage", false, ErrProtocol, false},
		{"missing-usage", finish + end, true, ErrUsage, false},
		{"early-usage", usage + end, true, ErrProtocol, false},
		{"missing-end", finish + usage, true, ErrProtocol, true},
		{"double-finish", finish + finish + usage + end, true, ErrProtocol, false},
		{"upstream-error", "event: error\ndata: secret\n\n", true, ErrUpstream, false},
		{"invalid-utf8", "data: \xff\n\n", true, ErrProtocol, false},
		{"bad-delta", "data: {\"choices\":[{\"delta\":{\"role\":\"user\"}}]}\n\n", true, ErrProtocol, false},
		{"large-event", "data: " + strings.Repeat("X", maxEvent/2) + "\ndata: " + strings.Repeat("Y", maxEvent/2) + "\n\n", true, ErrProtocol, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			u, out, err := execute(fixture(t, tc.data, nil), "openai", request("chat", tc.stream))
			if !errors.Is(err, tc.want) || u.Known != tc.known || strings.Contains(out, "secret") {
				t.Fatalf("%+v %v %s", u, err, out)
			}
		})
	}
}

func TestNoRedirectAndNoUpstreamErrorDisclosure(t *testing.T) {
	for _, status := range []int{307, 400, 429, 500} {
		calls := 0
		client := &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
			calls++
			return &http.Response{StatusCode: status, Header: http.Header{"Location": []string{"https://elsewhere.invalid/"}}, Body: io.NopCloser(strings.NewReader("upstream secret"))}, nil
		})}
		u, out, err := execute(client, "anthropic", request("messages", false))
		var h *HTTPError
		if calls != 1 || u.Known || out != "" || !errors.As(err, &h) || h.Status != status || !errors.Is(err, ErrUpstream) || strings.Contains(err.Error(), "secret") {
			t.Fatalf("calls=%d %+v %v", calls, u, err)
		}
	}
}

func TestCancellationAndClientWriteFailure(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Call(ctx, nil, account("openai"), request("chat", false), nil); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	for _, stream := range []bool{false, true} {
		ctx, cancel := context.WithCancel(context.Background())
		client := &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(cancelRead{cancel})}, nil
		})}
		if _, err := Call(ctx, client, account("openai"), request("chat", stream), func([]byte) error { return nil }); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
		cancel()
	}
	client := fixture(t, finish+usage+end, nil)
	if u, err := Call(context.Background(), client, account("deepseek"), request("chat", true), func([]byte) error { return io.ErrClosedPipe }); !errors.Is(err, io.ErrClosedPipe) || u.Known {
		t.Fatalf("%+v %v", u, err)
	}
}

type cancelRead struct{ cancel context.CancelFunc }

func (r cancelRead) Read([]byte) (int, error) { r.cancel(); return 0, context.Canceled }

func TestNoNetworkForInvalidConfigAndMock(t *testing.T) {
	client := &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) { t.Fatal("unexpected network access"); return nil, nil })}
	for _, protocol := range []string{"chat", "messages", "count"} {
		for _, stream := range []bool{false, true} {
			if protocol == "count" && stream {
				continue
			}
			u, out, err := execute(client, "mock", request(protocol, stream))
			if err != nil || u.Known != (protocol != "count") || out == "" || strings.Contains(out, "hello") || strings.Contains(out, "message_stop") || strings.Contains(out, "[DONE]") {
				t.Fatalf("%s: %+v %v %s", protocol, u, err, out)
			}
		}
	}
	beta := request("messages", false)
	beta.Beta = "feature\r\nHeader: value"
	for _, tc := range []struct {
		source string
		r      Request
		want   error
	}{
		{"invalid", request("chat", false), ErrUnavailable},
		{"openai", request("messages", false), ErrInvalidRequest},
		{"deepseek", request("count", true), ErrInvalidRequest},
		{"anthropic", beta, ErrInvalidRequest},
		{"anthropic", Request{Protocol: "chat"}, ErrInvalidRequest},
	} {
		if _, _, err := execute(client, tc.source, tc.r); !errors.Is(err, tc.want) {
			t.Fatal(err)
		}
	}
	if _, err := Call(context.Background(), client, Account{Provider: "openai"}, request("chat", false), func([]byte) error { return nil }); !errors.Is(err, ErrUnavailable) {
		t.Fatal(err)
	}
}
