package provider

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

type anthropicAdapter struct{}

func (anthropicAdapter) prepare(a Account, r Request, body document) (destination, error) {
	if a.QwenWorkspace != "" {
		return destination{}, ErrUnavailable
	}
	endpoint := "https://api.anthropic.com/v1/messages"
	switch r.Protocol {
	case "count":
		endpoint += "/count_tokens"
		delete(body, "stream")
	case "chat":
		if err := toAnthropic(body); err != nil {
			return destination{}, err
		}
	}
	headers := make(http.Header)
	headers.Set("x-api-key", a.Key)
	headers.Set("anthropic-version", "2023-06-01")
	if r.Protocol != "chat" && r.Beta != "" {
		if len(r.Beta) > 1024 || strings.Trim(r.Beta, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-,. _") != "" {
			return destination{}, ErrInvalidRequest
		}
		headers.Set("anthropic-beta", r.Beta)
	}
	return destination{url: endpoint, referenceHeader: "Request-Id", headers: headers}, nil
}

func toAnthropic(body document) error {
	var messages []struct {
		Role    string `json:"role"`
		Content string `json:"content"`
	}
	if json.Unmarshal(body["messages"], &messages) != nil {
		return ErrInvalidRequest
	}
	var system []string
	keep := messages[:0]
	for _, m := range messages {
		switch m.Role {
		case "system":
			if len(keep) > 0 {
				return ErrInvalidRequest
			} // Never move a late instruction ahead of user messages.
			system = append(system, m.Content)
		case "user", "assistant":
			keep = append(keep, m)
		default:
			return ErrInvalidRequest
		}
	}
	if len(keep) == 0 || keep[0].Role != "user" {
		return ErrInvalidRequest
	}
	if len(system) > 0 {
		body["system"] = raw(strings.Join(system, "\n\n"))
	}
	body["messages"] = raw(keep)
	delete(body, "n")
	delete(body, "stream_options")
	return nil
}

type claudeUsage struct {
	Input    *int64 `json:"input_tokens"`
	Output   *int64 `json:"output_tokens"`
	Creation *int64 `json:"cache_creation_input_tokens"`
	Read     *int64 `json:"cache_read_input_tokens"`
}

// Cache creation and cache hits are disjoint input categories on Messages.
// The gateway's two-rate tariff currently prices all three as input tokens.
func (m claudeUsage) input() (*int64, error) {
	if m.Input == nil || *m.Input < 0 || *m.Input > maxTokens {
		return nil, ErrUsage
	}
	n := *m.Input
	for _, cache := range []*int64{m.Read, m.Creation} {
		if cache != nil {
			if *cache < 0 || *cache > maxTokens-n {
				return nil, ErrUsage
			}
			n += *cache
		}
	}
	return &n, nil
}

type block struct {
	Type string `json:"type"`
	Text string `json:"text"`
}
type message struct {
	Type    string      `json:"type"`
	Role    string      `json:"role"`
	Content []block     `json:"content"`
	Usage   claudeUsage `json:"usage"`
	Stop    string      `json:"stop_reason"`
}

func finishReason(stop string) (string, error) {
	switch stop {
	case "end_turn", "stop_sequence":
		return "stop", nil
	case "max_tokens", "model_context_window_exceeded":
		return "length", nil
	case "refusal":
		return "content_filter", nil
	}
	return "", ErrProtocol
}
func publicMessage(b []byte, r Request) (document, error) {
	var obj document
	if json.Unmarshal(b, &obj) != nil || obj == nil {
		return nil, ErrProtocol
	}
	obj["model"] = raw(r.PublicModel)
	// Native tool IDs and session-specific content blocks must survive verbatim.
	return obj, nil
}

func (anthropicAdapter) decodeJSON(b []byte, r Request, emit func([]byte) error) (Usage, error) {
	if r.Protocol == "count" {
		var n struct {
			Input *int64 `json:"input_tokens"`
		}
		if json.Unmarshal(b, &n) != nil || n.Input == nil || *n.Input < 0 || *n.Input > maxTokens {
			return Usage{}, ErrProtocol
		}
		return Usage{}, emitJSON(emit, n)
	}
	var m message
	if json.Unmarshal(b, &m) != nil || m.Type != "message" || m.Role != "assistant" || m.Stop == "" || m.Content == nil {
		return Usage{}, ErrProtocol
	}
	in, err := m.Usage.input()
	if err != nil {
		return Usage{}, err
	}
	u, err := validUsage(in, m.Usage.Output)
	if err != nil {
		return Usage{}, err
	}
	if r.Protocol == "messages" {
		obj, err := publicMessage(b, r)
		if err != nil {
			return u, err
		}
		return u, emitJSON(emit, obj)
	}
	reason, err := finishReason(m.Stop)
	if err != nil {
		return u, err
	}
	var text strings.Builder
	for _, part := range m.Content {
		if part.Type == "text" {
			text.WriteString(part.Text)
		}
	}
	return u, emitJSON(emit, reply(r, text.String(), reason, u))
}

type envelope struct {
	Type         string          `json:"type"`
	Message      json.RawMessage `json:"message"`
	ContentBlock *block          `json:"content_block"`
	Delta        struct {
		Type string `json:"type"`
		Text string `json:"text"`
		Stop string `json:"stop_reason"`
	} `json:"delta"`
	Usage claudeUsage `json:"usage"`
	Index *int        `json:"index"`
}

func (anthropicAdapter) decodeStream(rd io.Reader, r Request, emit func([]byte) error) (Usage, error) {
	var result Usage
	var initial claudeUsage
	var active bool
	next := 0
	native := r.Protocol == "messages"
	err := events(rd, func(name string, b []byte) (bool, error) {
		var ev envelope
		if json.Unmarshal(b, &ev) != nil || name != "" && name != ev.Type {
			return false, ErrProtocol
		}
		send := func(v any) error { return sendEvent(emit, "", v) }
		switch ev.Type {
		case "ping":
			if native {
				return false, sendEvent(emit, "ping", json.RawMessage(b))
			}
			return false, nil
		case "error":
			return false, ErrUpstream
		case "message_start":
			if initial.Input != nil {
				return false, ErrProtocol
			}
			var m message
			if json.Unmarshal(ev.Message, &m) != nil || m.Type != "message" || m.Role != "assistant" {
				return false, ErrProtocol
			}
			if _, err := m.Usage.input(); err != nil {
				return false, err
			}
			initial = m.Usage
			if !native {
				return false, send(chunk(r, map[string]string{"role": "assistant"}, nil))
			}
			start, err := publicMessage(ev.Message, r)
			if err != nil {
				return false, err
			}
			var frame document
			if json.Unmarshal(b, &frame) != nil {
				return false, ErrProtocol
			}
			frame["message"] = raw(start)
			return false, sendEvent(emit, ev.Type, frame)
		case "content_block_start", "content_block_delta", "content_block_stop":
			if initial.Input == nil || result.Known || ev.Index == nil || *ev.Index != next {
				return false, ErrProtocol
			}
			text := ""
			switch ev.Type {
			case "content_block_start":
				if active || ev.ContentBlock == nil || ev.ContentBlock.Type == "" {
					return false, ErrProtocol
				}
				active = true
				if ev.ContentBlock.Type == "text" {
					text = ev.ContentBlock.Text
				}
			case "content_block_delta":
				if !active || ev.Delta.Type == "" {
					return false, ErrProtocol
				}
				if ev.Delta.Type == "text_delta" {
					text = ev.Delta.Text
				}
			case "content_block_stop":
				if !active {
					return false, ErrProtocol
				}
				active = false
				next++
			}
			if !native && text != "" {
				return false, send(chunk(r, map[string]string{"content": text}, nil))
			}
		case "message_delta":
			if initial.Input == nil || active || result.Known || ev.Delta.Stop == "" {
				return false, ErrProtocol
			}
			// Deltas carry cumulative counts but may omit unchanged categories.
			if ev.Usage.Input == nil {
				ev.Usage.Input = initial.Input
			}
			if ev.Usage.Read == nil {
				ev.Usage.Read = initial.Read
			}
			if ev.Usage.Creation == nil {
				ev.Usage.Creation = initial.Creation
			}
			input, err := ev.Usage.input()
			if err != nil {
				return false, err
			}
			u, err := validUsage(input, ev.Usage.Output)
			if err != nil {
				return false, err
			}
			result = u
			if !native {
				reason, err := finishReason(ev.Delta.Stop)
				if err != nil {
					return false, err
				}
				if err := send(chunk(r, map[string]string{}, reason)); err != nil {
					return false, err
				}
				return false, send(chatObject(r, []any{}, u))
			}
		case "message_stop":
			if !result.Known {
				return false, ErrUsage
			}
			return true, nil
		default:
			return false, ErrProtocol
		}
		if native {
			return false, sendEvent(emit, ev.Type, json.RawMessage(b))
		}
		return false, nil
	})
	return result, err
}
