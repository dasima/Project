package provider

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
)

// compatible implements the common Chat Completions contract. Hooks only
// describe differences in the upstream request or token accounting.
type compatible struct {
	endpoint     string
	workspaceURL func(string) (string, error)
	configure    func(document)
	adjustUsage  func(Usage, *chatUsage) (Usage, error)
}

func (c compatible) prepare(a Account, r Request, body document) (destination, error) {
	endpoint := c.endpoint
	if a.QwenWorkspace != "" {
		if c.workspaceURL == nil {
			return destination{}, ErrUnavailable
		}
		var err error
		endpoint, err = c.workspaceURL(a.QwenWorkspace)
		if err != nil {
			return destination{}, err
		}
	}
	if r.Protocol != "chat" {
		return destination{}, ErrInvalidRequest
	}
	// Ingress enforces one text choice. Some compatible APIs do not accept n.
	delete(body, "n")
	if c.configure != nil {
		c.configure(body)
	}
	if r.Stream {
		body["stream_options"] = raw(map[string]bool{"include_usage": true})
	}
	return destination{
		url:             endpoint,
		referenceHeader: "X-Request-Id",
		headers:         http.Header{"Authorization": {"Bearer " + a.Key}},
	}, nil
}

func useCompletionLimit(body document) {
	if n, ok := body["max_tokens"]; ok {
		body["max_completion_tokens"] = n
		delete(body, "max_tokens")
	}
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

func allowedFinish(s string) bool { return s == "stop" || s == "length" || s == "content_filter" }

type chatResponse struct {
	Error    *json.RawMessage `json:"error"`
	BaseResp *miniMaxStatus   `json:"base_resp"`
	Choices  []struct {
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
	Usage *chatUsage `json:"usage"`
}

type chatUsage struct {
	In      *int64 `json:"prompt_tokens"`
	Out     *int64 `json:"completion_tokens"`
	Total   *int64 `json:"total_tokens"`
	Details *struct {
		Reasoning *int64 `json:"reasoning_tokens"`
	} `json:"completion_tokens_details"`
}

func (resp chatResponse) failed() bool {
	return resp.Error != nil || resp.BaseResp.failed()
}

func (c compatible) tokens(resp chatResponse) (Usage, error) {
	if resp.Usage == nil {
		return Usage{}, ErrUsage
	}
	u, err := validUsage(resp.Usage.In, resp.Usage.Out)
	if err != nil {
		return Usage{}, err
	}
	if c.adjustUsage != nil {
		u, err = c.adjustUsage(u, resp.Usage)
		if err != nil {
			return Usage{}, err
		}
	}
	total := resp.Usage.Total
	if total != nil && *total != u.Input+u.Output {
		return Usage{}, ErrUsage
	}
	return u, nil
}

func (c compatible) decodeJSON(b []byte, r Request, emit func([]byte) error) (Usage, error) {
	var resp chatResponse
	if json.Unmarshal(b, &resp) != nil {
		return Usage{}, ErrProtocol
	}
	if resp.failed() {
		return Usage{}, ErrUpstream
	}
	if len(resp.Choices) != 1 {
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
	u, err := c.tokens(resp)
	if err != nil {
		return Usage{}, err
	}
	return u, emitJSON(emit, reply(r, content, *choice.Finish, u))
}

func (c compatible) decodeStream(rd io.Reader, r Request, emit func([]byte) error) (Usage, error) {
	var result Usage
	var finished bool
	err := events(rd, func(name string, b []byte) (bool, error) {
		if name == "error" {
			return false, ErrUpstream
		}
		if strings.TrimSpace(string(b)) == "[DONE]" {
			if !result.Known {
				return false, ErrUsage
			}
			if !finished {
				return false, ErrProtocol
			}
			return true, nil
		}
		var evt chatResponse
		if json.Unmarshal(b, &evt) != nil || len(evt.Choices) > 1 || result.Known {
			return false, ErrProtocol
		}
		if evt.failed() {
			return false, ErrUpstream
		}
		if len(evt.Choices) == 1 {
			item := evt.Choices[0]
			if item.Index != 0 || item.Delta == nil || finished {
				return false, ErrProtocol
			}
			delta := map[string]string{}
			if item.Delta.Role != "" {
				if item.Delta.Role != "assistant" {
					return false, ErrProtocol
				}
				delta["role"] = "assistant"
			}
			if item.Delta.Content != nil {
				delta["content"] = *item.Delta.Content
			}
			if item.Finish != nil {
				if !allowedFinish(*item.Finish) {
					return false, ErrProtocol
				}
				finished = true
			}
			if len(delta) > 0 || finished {
				if err := sendEvent(emit, "", chunk(r, delta, item.Finish)); err != nil {
					return false, err
				}
			}
		}
		if evt.Usage != nil {
			if !finished {
				return false, ErrProtocol
			}
			u, err := c.tokens(evt)
			if err != nil {
				return false, err
			}
			result = u
			return false, sendEvent(emit, "", chatObject(r, []any{}, u))
		}
		if len(evt.Choices) == 0 {
			return false, ErrProtocol
		}
		return false, nil
	})
	return result, err
}
