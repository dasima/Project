package phase1

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"
)

// Client 只负责一次 LLM API 调用。工具的执行和下一轮对话由外层循环负责。
type Client struct {
	endpoint, model, key string
	httpClient           *http.Client
}

func NewClient(endpoint, model, key string) (*Client, error) {
	u, err := url.Parse(endpoint)
	if err != nil || len(endpoint) > 2048 || u.Hostname() == "" || u.User != nil ||
		strings.ContainsAny(endpoint, "?#") || !strings.HasSuffix(u.Path, "/chat/completions") {
		return nil, errors.New("请填写不含凭据或查询参数的完整 Chat Completions 地址")
	}
	ip, _ := netip.ParseAddr(u.Hostname())
	local := ip.IsLoopback() || strings.EqualFold(u.Hostname(), "localhost")
	if u.Scheme != "https" && !(local && u.Scheme == "http") {
		return nil, errors.New("模型接口必须使用 HTTPS，回环地址可用 HTTP")
	}
	if strings.TrimSpace(model) == "" || len(model) > 256 || len(key) > 4096 || strings.ContainsAny(model+key, "\r\n") {
		return nil, errors.New("模型名称或密钥格式无效")
	}
	return &Client{endpoint: endpoint, model: model, key: key, httpClient: &http.Client{
		Timeout: 20 * time.Second,
		// 禁止将问题、证据和凭据自动转发到重定向地址。
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

func (c *Client) ModelName() string { return c.model }

func (c *Client) Complete(ctx context.Context, req Request) (Reply, error) {
	// messages 携带对话历史，tools 描述可用函数，auto 允许模型选工具或直接作答。
	req.Model, req.ToolChoice = c.model, "auto"
	var tools []json.RawMessage
	if len(req.Messages) == 0 || json.Unmarshal(req.Tools, &tools) != nil || len(tools) == 0 {
		return Reply{}, errors.New("请提供对话消息和工具定义数组")
	}
	payload, err := json.Marshal(req)
	if err != nil || len(payload) > 512<<10 {
		return Reply{}, errors.New("模型请求格式有误或超过 512 KiB")
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(payload))
	if err != nil {
		return Reply{}, errors.New("模型请求配置无效")
	}
	r.Header.Set("Content-Type", "application/json")
	// API Key 只放在鉴权头里，不能放进发给模型的对话或日志。
	if c.key != "" {
		r.Header.Set("Authorization", "Bearer "+c.key)
	}
	res, err := c.httpClient.Do(r)
	if err != nil {
		return Reply{}, modelIOError(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		// 上游错误正文可能包含原始日志、密钥或用户输入，只透出状态码。
		return Reply{}, fmt.Errorf("模型接口返回 HTTP %d", res.StatusCode)
	}
	const limit = 256 << 10
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return Reply{}, modelIOError(err)
	}
	if len(body) > limit || !utf8.Valid(body) {
		return Reply{}, errors.New("模型响应超过 256 KiB 或编码无效")
	}
	return decodeReply(body)
}

func modelIOError(err error) error {
	if errors.Is(err, context.Canceled) {
		return context.Canceled
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Errorf("模型调用超时 (%w)", context.DeadlineExceeded)
	}
	return errors.New("模型连接失败或响应中断")
}

func decodeReply(body []byte) (Reply, error) {
	// 非流式调用一次返回完整的 choices。工具消息的 content 可以为 null。
	var wire struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Message
				Refusal string `json:"refusal"`
			} `json:"message"`
		} `json:"choices"`
		Usage *struct {
			Prompt     *int `json:"prompt_tokens"`
			Completion *int `json:"completion_tokens"`
			Total      *int `json:"total_tokens"`
		} `json:"usage"`
	}
	if json.Unmarshal(body, &wire) != nil || len(wire.Choices) != 1 {
		return Reply{}, errors.New("模型响应格式有误，预期只有一个候选结果")
	}
	choice := wire.Choices[0]
	msg := choice.Message.Message
	out := Reply{FinishReason: choice.FinishReason}
	// usage 是本轮供应商报告的用量。缺失时保留 nil，不能误记为免费。
	if u := wire.Usage; u != nil {
		if u.Prompt == nil || u.Completion == nil || u.Total == nil ||
			*u.Prompt < 0 || *u.Completion < 0 || *u.Total < *u.Prompt || *u.Total-*u.Prompt != *u.Completion {
			return Reply{}, errors.New("模型响应中的 token 用量缺失或不一致")
		}
		out.Usage = &Usage{PromptTokens: *u.Prompt, CompletionTokens: *u.Completion, TotalTokens: *u.Total}
	}
	if msg.Role != "assistant" || choice.Message.Refusal != "" {
		return out, errors.New("模型拒绝回答或返回了错误的消息角色")
	}
	// finish_reason 表示本轮为何停止。截断的文本和半截工具参数均不可执行。
	switch choice.FinishReason {
	case "tool_calls":
		if len(msg.ToolCalls) == 0 {
			return out, errors.New("模型未返回工具调用")
		}
	case "stop":
		if len(msg.ToolCalls) != 0 || strings.TrimSpace(msg.Content) == "" {
			return out, errors.New("模型最终消息与停止原因不符")
		}
	case "length":
		return out, errors.New("模型输出达到长度上限，内容已截断")
	default:
		return out, errors.New("模型未正常完成回答")
	}
	out.Message = msg
	return out, nil
}
