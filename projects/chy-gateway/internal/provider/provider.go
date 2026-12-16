// Package provider exposes a single, bounded call to an authorized model API.
// The gateway owns authorization, retries, settlement and final stream markers.
package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Group binds a public alias to the expected upstream model and its quota pool.
// Zero limits leave only the per-project limits in effect.
type Group struct {
	Name, Upstream  string
	RPM, Concurrent int
}

type Account struct {
	Provider, Model, Key string
	Groups               map[string]Group // Read-only, keyed by public model ID.
}
type Request struct {
	Protocol               string // chat, messages, count
	Body                   []byte
	Stream                 bool
	RequestID, PublicModel string
	Beta                   string       // Optional Anthropic API feature flags for native clients.
	OnReference            func(string) // Optional vendor reference for billing reconciliation.
}
type Usage struct {
	Input, Output int64
	Known         bool
}

var (
	ErrInvalidRequest = errors.New("unsupported provider request")
	ErrUpstream       = errors.New("upstream call failed")
	ErrUnavailable    = errors.New("provider unavailable")
	ErrProtocol       = errors.New("invalid upstream response")
	ErrUsage          = errors.New("unconfirmed upstream usage")
)

type HTTPError struct{ Status int }

func (e *HTTPError) Error() string { return fmt.Sprintf("upstream HTTP %d", e.Status) }
func (e *HTTPError) Unwrap() error { return ErrUpstream }

type document map[string]json.RawMessage

func raw(v any) json.RawMessage { b, _ := json.Marshal(v); return b }

const maxResponse = 16 << 20
const maxTokens int64 = 1<<53 - 1

// Call never forwards caller cookies, authorization headers, target URLs or
// vendor error payloads. JSON responses are emitted once; SSE writes omit
// [DONE] and message_stop so callers can durably save usage before finalizing.
func Call(ctx context.Context, client *http.Client, a Account, r Request, emit func([]byte) error) (Usage, error) {
	if err := ctx.Err(); err != nil {
		return Usage{}, err
	}
	if emit == nil || (r.Protocol != "chat" && r.Protocol != "messages" && r.Protocol != "count") || (r.Stream && r.Protocol == "count") {
		return Usage{}, ErrInvalidRequest
	}
	var body document
	if json.Unmarshal(r.Body, &body) != nil || body == nil || len(body["messages"]) == 0 {
		return Usage{}, ErrInvalidRequest
	}
	if a.Provider == "mock" {
		return mock(ctx, a.Model, body, r, emit)
	}
	if strings.TrimSpace(a.Key) == "" || strings.TrimSpace(a.Model) == "" {
		return Usage{}, ErrUnavailable
	}
	if a.Provider != "anthropic" && r.Protocol != "chat" {
		return Usage{}, ErrInvalidRequest
	}
	body["model"] = raw(a.Model)
	if r.Protocol != "count" {
		body["stream"] = raw(r.Stream)
	}
	endpoint := ""
	switch a.Provider {
	case "openai", "deepseek":
		if a.Provider == "openai" {
			endpoint = "https://api.openai.com/v1/chat/completions"
			// Newer OpenAI models require max_completion_tokens, including reasoning.
			if n, ok := body["max_tokens"]; ok {
				body["max_completion_tokens"] = n
				delete(body, "max_tokens")
			}
		} else {
			endpoint = "https://api.deepseek.com/chat/completions"
		}
		if r.Stream {
			body["stream_options"] = raw(map[string]bool{"include_usage": true})
		}
	case "anthropic":
		endpoint = "https://api.anthropic.com/v1/messages"
		if r.Protocol == "count" {
			endpoint += "/count_tokens"
			delete(body, "stream")
		}
		if r.Protocol == "chat" {
			if err := toAnthropic(body); err != nil {
				return Usage{}, err
			}
		}
	default:
		return Usage{}, ErrUnavailable
	}
	b, err := json.Marshal(body)
	if err != nil {
		return Usage{}, ErrInvalidRequest
	}
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(b))
	if err != nil {
		return Usage{}, ErrInvalidRequest
	}
	req.Header.Set("Content-Type", "application/json")
	if r.Stream {
		req.Header.Set("Accept", "text/event-stream")
	} else {
		req.Header.Set("Accept", "application/json")
	}
	if a.Provider == "anthropic" {
		req.Header.Set("x-api-key", a.Key)
		req.Header.Set("anthropic-version", "2023-06-01")
		if r.Protocol != "chat" && r.Beta != "" {
			if len(r.Beta) > 1024 || strings.Trim(r.Beta, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-,. _") != "" {
				return Usage{}, ErrInvalidRequest
			}
			req.Header.Set("anthropic-beta", r.Beta)
		}
	} else {
		req.Header.Set("Authorization", "Bearer "+a.Key)
	}
	hc := http.Client{Timeout: 180 * time.Second}
	if client != nil {
		hc.Transport = client.Transport
		if client.Timeout > 0 {
			hc.Timeout = client.Timeout
		}
	}
	hc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := hc.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return Usage{}, ctx.Err()
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return Usage{}, context.DeadlineExceeded
		}
		return Usage{}, ErrUpstream
	}
	defer resp.Body.Close()
	if r.OnReference != nil {
		header := "X-Request-Id"
		if a.Provider == "anthropic" {
			header = "Request-Id"
		}
		ref := resp.Header.Get(header)
		if len(ref) > 0 && len(ref) <= 128 && strings.Trim(ref, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-") == "" {
			r.OnReference(ref)
		}
	}
	if resp.StatusCode != http.StatusOK {
		return Usage{}, &HTTPError{resp.StatusCode}
	}
	if r.Stream {
		var u Usage
		if a.Provider == "anthropic" {
			u, err = anthropicStream(resp.Body, r, emit)
		} else {
			u, err = chatStream(resp.Body, r, emit)
		}
		if err != nil && ctx.Err() != nil {
			return u, ctx.Err()
		}
		return u, err
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if err != nil {
		if ctx.Err() != nil {
			return Usage{}, ctx.Err()
		}
		return Usage{}, readError(err)
	}
	if len(data) > maxResponse {
		return Usage{}, ErrProtocol
	}
	if a.Provider == "anthropic" {
		return anthropicJSON(data, r, emit)
	}
	return chatJSON(data, r, emit)
}

func readError(err error) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	return ErrUpstream
}

func emitJSON(emit func([]byte) error, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return ErrProtocol
	}
	return emit(b)
}
func chatObject(r Request, choices []any, u Usage) map[string]any {
	kind := "chat.completion"
	if r.Stream {
		kind += ".chunk"
	}
	doc := map[string]any{"id": r.RequestID, "model": r.PublicModel, "object": kind, "choices": choices}
	if u.Known {
		doc["usage"] = map[string]int64{"prompt_tokens": u.Input, "completion_tokens": u.Output, "total_tokens": u.Input + u.Output}
	}
	return doc
}
func reply(r Request, content string, finish string, u Usage) map[string]any {
	message := map[string]string{"role": "assistant", "content": content}
	return chatObject(r, []any{map[string]any{"index": 0, "message": message, "finish_reason": finish}}, u)
}
func chunk(r Request, delta map[string]string, finish any) map[string]any {
	return chatObject(r, []any{map[string]any{"index": 0, "delta": delta, "finish_reason": finish}}, Usage{})
}
func validUsage(in, out *int64) (Usage, error) {
	if in == nil || out == nil || *in < 0 || *out < 0 || *in > maxTokens || *out > maxTokens-*in {
		return Usage{}, ErrUsage
	}
	return Usage{*in, *out, true}, nil
}
func allowedFinish(s string) bool { return s == "stop" || s == "length" || s == "content_filter" }

type chatResponse struct {
	Error   json.RawMessage `json:"error"`
	Choices []struct {
		Index   int `json:"index"`
		Message struct {
			Role    string
			Content *string
		} `json:"message"`
		Delta *struct {
			Role    string
			Content *string
		} `json:"delta"`
		Finish *string `json:"finish_reason"`
	} `json:"choices"`
	Usage *struct {
		In    *int64 `json:"prompt_tokens"`
		Out   *int64 `json:"completion_tokens"`
		Total *int64 `json:"total_tokens"`
	} `json:"usage"`
}

func (resp chatResponse) tokens() (Usage, error) {
	if resp.Usage == nil {
		return Usage{}, ErrUsage
	}
	u, err := validUsage(resp.Usage.In, resp.Usage.Out)
	if err != nil || (resp.Usage.Total != nil && *resp.Usage.Total != u.Input+u.Output) {
		return Usage{}, ErrUsage
	}
	return u, nil
}
func chatJSON(b []byte, r Request, emit func([]byte) error) (Usage, error) {
	var resp chatResponse
	if json.Unmarshal(b, &resp) != nil || resp.Error != nil || len(resp.Choices) != 1 {
		return Usage{}, ErrProtocol
	}
	choice := resp.Choices[0]
	if choice.Index != 0 || choice.Message.Role != "assistant" || choice.Finish == nil || !allowedFinish(*choice.Finish) {
		return Usage{}, ErrProtocol
	}
	content := ""
	if choice.Message.Content != nil {
		content = *choice.Message.Content
	} else if *choice.Finish != "content_filter" {
		return Usage{}, ErrProtocol
	}
	u, err := resp.tokens()
	if err != nil {
		return Usage{}, err
	}
	return u, emitJSON(emit, reply(r, content, *choice.Finish, u))
}
