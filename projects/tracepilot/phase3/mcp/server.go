// Package mcp 实现教学用 MCP stdio 子集。一个连接只暴露一个只读检索工具。
package mcp

import (
	"bufio"
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"time"
	"unicode/utf8"
)

const (
	version   = "2025-06-18"
	toolName  = "search_knowledge"
	maxLine   = 256 << 10
	maxResult = 96 << 10
	timeout   = 10 * time.Second
)

//go:embed tool.json
var definition json.RawMessage

// Handler 由宿主绑定可信的工作区、服务、问题和索引。参数只允许模型填写三个字段。
type Handler func(context.Context, json.RawMessage) (json.RawMessage, error)

var errArgs = errors.New("search_knowledge 参数不合法")

// object 拒绝重复键。用 map 精确匹配字段名，避免大小写不同的字段覆盖原值。
func object(data []byte) (map[string]json.RawMessage, bool) {
	if !utf8.Valid(data) || !json.Valid(data) {
		return nil, false
	}
	d := json.NewDecoder(bytes.NewReader(data))
	if t, _ := d.Token(); t != json.Delim('{') {
		return nil, false
	}
	out := map[string]json.RawMessage{}
	for d.More() {
		t, err := d.Token()
		k, ok := t.(string)
		if err != nil || !ok || out[k] != nil {
			return nil, false
		}
		var val json.RawMessage
		if d.Decode(&val) != nil {
			return nil, false
		}
		out[k] = val
	}
	return out, true
}

func str(v json.RawMessage) string {
	var s string
	_ = json.Unmarshal(v, &s)
	return s
}

// Validate 同时用于客户端提前拒绝与服务端独立复核，绝不从工具参数读取权限范围。
func Validate(params json.RawMessage) error {
	if len(params) > 4096 {
		return errArgs
	}
	a, ok := object(params)
	var k int
	if !ok || len(a) != 3 || json.Unmarshal(a["top_k"], &k) != nil || k < 1 || k > 5 ||
		!slices.Contains([]string{"latency", "connection_pool", "rate_limit", "release", "other"}, str(a["topic"])) ||
		!slices.Contains([]string{"runbook", "postmortem", "all"}, str(a["document_type"])) {
		return errArgs
	}
	return nil
}

type fields = map[string]any

func lines(r io.Reader) *bufio.Scanner {
	s := bufio.NewScanner(r)
	s.Buffer(make([]byte, 4096), maxLine)
	return s
}

// Serve 按 MCP stdio 约定每行读写一条 UTF-8 JSON-RPC 消息。stdout 不写日志。
// 通知不产生响应，读到 EOF 时结束。宿主如需中断阻塞读取，可关闭输入流。
func Serve(ctx context.Context, in io.Reader, out io.Writer, h Handler) error {
	if h == nil {
		return errors.New("缺少知识查询处理器")
	}
	s := lines(in)
	var session server
	for s.Scan() {
		if err := ctx.Err(); err != nil {
			return err
		}
		res := session.dispatch(ctx, s.Bytes(), h)
		if res == nil {
			continue
		}
		b, err := json.Marshal(res)
		if err != nil || len(b)+1 >= maxLine {
			b, _ = json.Marshal(fault(res["id"], -32603, "Response too large"))
		}
		if _, err := out.Write(append(b, '\n')); err != nil {
			return err
		}
	}
	return s.Err()
}

type server struct{ negotiated, ready bool }

func fault(id any, code int, message string) fields {
	return fields{"jsonrpc": "2.0", "id": id, "error": fields{"code": code, "message": message}}
}

func validID(raw json.RawMessage) bool {
	if len(raw) == 0 || len(raw) > 256 {
		return false
	}
	var n int64
	return raw[0] == '"' || (raw[0] != 'n' && json.Unmarshal(raw, &n) == nil)
}

func (s *server) dispatch(ctx context.Context, data []byte, h Handler) fields {
	if !json.Valid(data) || !utf8.Valid(data) {
		return fault(nil, -32700, "Parse error")
	}
	req, ok := object(data)
	id, method := req["id"], str(req["method"])
	if !ok || str(req["jsonrpc"]) != "2.0" || method == "" || (id != nil && !validID(id)) {
		return fault(nil, -32600, "Invalid request")
	}
	if id == nil {
		if method == "notifications/initialized" && s.negotiated {
			s.ready = true
		}
		return nil
	}
	success := func(result any) fields { return fields{"jsonrpc": "2.0", "id": id, "result": result} }
	p, _ := object(req["params"])
	switch method {
	case "ping":
		return success(fields{})
	case "initialize":
		if s.negotiated || str(p["protocolVersion"]) == "" {
			return fault(id, -32602, "Invalid initialization")
		}
		s.negotiated = true
		return success(fields{"protocolVersion": version, "capabilities": fields{"tools": fields{}},
			"serverInfo": fields{"name": "tracepilot-knowledge", "version": "1.0.0"}})
	}
	if !s.ready {
		return fault(id, -32002, "Server not initialized")
	}
	switch method {
	case "tools/list":
		return success(fields{"tools": []json.RawMessage{definition}})
	case "tools/call":
		args := p["arguments"]
		if str(p["name"]) != toolName || Validate(args) != nil {
			return fault(id, -32602, "Invalid tool or arguments")
		}
		callCtx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		content, err := h(callCtx, args)
		if err != nil || callCtx.Err() != nil || len(content) > maxResult || !utf8.Valid(content) || !json.Valid(content) {
			// 宿主错误可能带凭据、路径或未脱敏的查询，统一映射成安全错误。
			return success(toolResult("SEARCH_FAILED", true))
		}
		return success(toolResult(string(content), false))
	default:
		return fault(id, -32601, "Method not found")
	}
}

func toolResult(text string, failed bool) fields {
	return fields{"content": []fields{{"type": "text", "text": text}}, "isError": failed}
}
