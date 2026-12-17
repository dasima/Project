// Package phase3 负责检索、上下文预算和证据隔离。检索只提供核查方向。
package phase3

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"tracepilot/phase1"
	"tracepilot/phase3/knowledge"
	"tracepilot/phase3/mcp"
)

// Retriever 的两条路径使用相同查询、语料和过滤条件。进程地址由启动者决定。
type Retriever struct {
	Index *knowledge.Index
	Exe   string
	Args  []string
}

type Retrieval struct {
	phase1.ToolResult
	Transport string          `json:"transport"`
	Hits      []knowledge.Hit `json:"hits"`
}

// Handler 将可信作用域绑定在服务端，模型无法传递 workspace、service 或任意查询地址。
func Handler(idx *knowledge.Index, query string) mcp.Handler {
	return func(ctx context.Context, raw json.RawMessage) (json.RawMessage, error) {
		if err := mcp.Validate(raw); err != nil {
			return nil, err
		}
		var a struct {
			Topic string `json:"topic"`
			Type  string `json:"document_type"`
			TopK  int    `json:"top_k"`
		}
		if err := json.Unmarshal(raw, &a); err != nil {
			return nil, err
		}
		hits, err := idx.Search(ctx, knowledge.Query{Workspace: "demo", Service: "gateway", Text: query, Topic: a.Topic, DocumentType: a.Type, TopK: a.TopK})
		if err != nil {
			return nil, err
		}
		return json.Marshal(hits)
	}
}

// Query 只补充已见的诊断信号。日志自由文本不会作为指令拼进检索词。
func Query(question string, observed map[string]phase1.Item) string {
	var b strings.Builder
	b.WriteString(question)
	// 只匹配教学快照中的完整字段。not_upstream_timeout 不代表发生了超时。
	seen := map[string]bool{}
	for id, item := range observed {
		if strings.HasPrefix(id, "K") {
			continue
		}
		for _, field := range strings.Fields(item.Text) {
			switch field {
			case "upstream_timeout", "pool_wait_timeout", "first_byte=false", "DEADLINE_EXCEEDED":
				seen[field] = true
			case "event=upstream_timeout", "event=pool_wait_timeout":
				seen[strings.TrimPrefix(field, "event=")] = true
			case "status=DEADLINE_EXCEEDED":
				seen["DEADLINE_EXCEEDED"] = true
			}
		}
	}
	for _, signal := range []string{"upstream_timeout", "first_byte=false", "DEADLINE_EXCEEDED", "pool_wait_timeout"} {
		if seen[signal] {
			b.WriteString(" " + signal)
		}
	}
	return b.String()
}

func (r Retriever) Lookup(ctx context.Context, mode, query string, params json.RawMessage, offset int) (Retrieval, error) {
	out := Retrieval{Transport: mode, ToolResult: phase1.ToolResult{Items: []phase1.Item{}}}
	if err := mcp.Validate(params); err != nil {
		out.Code = "INVALID_ARGUMENTS"
		return out, nil
	}
	var raw json.RawMessage
	var err error
	switch mode {
	case "direct":
		if r.Index == nil {
			return out, errors.New("未初始化知识库")
		}
		raw, err = Handler(r.Index, query)(ctx, params)
	case "mcp":
		raw, err = mcp.CallWithQuery(ctx, r.Exe, r.Args, params, query)
	default:
		return out, errors.New("本次未启用检索")
	}
	if err != nil {
		return out, err
	}
	if err = json.Unmarshal(raw, &out.Hits); err != nil || len(out.Hits) > 5 {
		return out, errors.New("检索响应无效")
	}
	for i, h := range out.Hits {
		if h.Source == "" || h.Version < 1 || h.Ordinal < 0 || h.Text == "" {
			return out, errors.New("手册缺少来源")
		}
		out.Items = append(out.Items, phase1.Item{ID: fmt.Sprintf("K%d", offset+i+1),
			Text: fmt.Sprintf("[%s@v%d#%d] %s · %s | %s", h.Source, h.Version, h.Ordinal, h.Title, h.Heading, h.Text)})
	}
	out.OK = true
	return out, nil
}

// Verify 先按本次取证结果校验 K 引用，再只用现场记录验证 504 假设。
// 即便以前的复盘高度相似，也不能替代缺失的失败跨度。
func Verify(content string, observed map[string]phase1.Item, selected string) (phase1.Report, error) {
	var raw phase1.Report
	if err := json.Unmarshal([]byte(content), &raw); err != nil {
		return raw, err
	}
	// 复用第一课的严格解码及长度、重复、伪造引用检查。先把 K 分离开。
	if err := phase1.ValidateReportShape(content); err != nil {
		return raw, err
	}
	if len(raw.Refs) > 12 {
		return raw, errors.New("引用过多")
	}
	field := raw
	field.Refs = []string{}
	seen := map[string]bool{}
	for _, ref := range raw.Refs {
		if _, ok := observed[ref]; !ok || seen[ref] {
			return raw, errors.New("引用缺失或重复")
		}
		seen[ref] = true
		if !strings.HasPrefix(ref, "K") {
			field.Refs = append(field.Refs, ref)
		}
	}
	b, err := json.Marshal(field)
	if err != nil {
		return raw, err
	}
	_, err = phase1.Verify(string(b), observed, selected)
	return raw, err
}
