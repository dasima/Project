// Package phase1 用一次网关 504 排查讲解 Chat Completions 的原生工具调用。
// 建议先读 Run，再沿着 Complete、runTool、checkReport 看数据经过哪些边界。
package phase1

import (
	"context"
	"encoding/json"
)

// Model 只有一个网络动作。测试时可以用预先编写的回复替换远程模型。
type Model interface {
	ModelName() string
	Complete(context.Context, Request) (Reply, error)
}

// Request 是发往模型的 JSON 主体。鉴权信息留在 HTTP 请求头。
type Request struct {
	Model      string          `json:"model"`
	Messages   []Message       `json:"messages"`
	Tools      json.RawMessage `json:"tools"`
	ToolChoice string          `json:"tool_choice"`
}

// Message 是消息历史里的一个元素。assistant 可以请求工具，tool 负责逐个回填。
// 纯工具调用允许 content 为空。空字符串与提供商返回的 null 在此统一处理。
type Message struct {
	Role       string     `json:"role"`
	Content    string     `json:"content"`
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
}
type ToolCall struct {
	ID       string   `json:"id"`
	Type     string   `json:"type"`
	Function Function `json:"function"`
}
type Function struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"` // 线上的字段是 JSON 字符串，Go 仍需解析一次。
}
type Usage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
}

// Reply 只保留第一条候选和用量。nil 表示供应商没给出可用的用量。
type Reply struct {
	Message      Message `json:"message"`
	FinishReason string  `json:"finish_reason"`
	Usage        *Usage  `json:"usage,omitempty"`
}

// Fixture 只留在 Go 进程。只有实际查询命中的 Items 会进入模型上下文。
type Fixture struct {
	Question string
	Selected string
	Logs     []Item
	Traces   []Item
}
type Item struct {
	ID      string `json:"id"`
	At      string `json:"at"`
	TraceID string `json:"trace_id"`
	Text    string `json:"text"`
}
type ToolResult struct {
	OK        bool   `json:"ok"`
	Items     []Item `json:"items"`
	Code      string `json:"code,omitempty"`
	Truncated bool   `json:"truncated"`
}
type Report struct {
	Status       string   `json:"status"`
	Summary      string   `json:"summary"`
	Refs         []string `json:"refs"`
	NextCheck    string   `json:"next_check"`
	Alternatives []string `json:"alternatives"`
}

// Round 将“发送请求、拿到决策、回填工具结果”放在一起，方便逐轮调试。
type Round struct {
	Request Request   `json:"request"`
	Reply   Reply     `json:"reply"`
	Results []Message `json:"results"`
}
type Lesson struct {
	ID       string  `json:"id"`
	Title    string  `json:"title"`
	Question string  `json:"question"`
	Rounds   []Round `json:"rounds"`
	Report   Report  `json:"report"`
}
