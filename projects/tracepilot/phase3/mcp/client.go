package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"unicode/utf8"
)

var errProtocol = errors.New("MCP 握手、工具定义或返回格式不符合约定")

// Call 只接受宿主选择的绝对路径和固定参数。一次查询启动一个进程，隔离上下文。
// 不通过 shell，子进程不继承 TRACEPILOT_KEY、数据库配置、代理或云服务凭据。
func Call(ctx context.Context, exe string, args []string, params json.RawMessage) (json.RawMessage, error) {
	return CallWithQuery(ctx, exe, args, params, "")
}

// CallWithQuery 为本次进程单独提供宿主筛选的检索词，不将问题写入命令行。
func CallWithQuery(ctx context.Context, exe string, args []string, params json.RawMessage, query string) (json.RawMessage, error) {
	if len(query) > 8192 || !utf8.ValidString(query) || strings.ContainsRune(query, 0) {
		return nil, errors.New("MCP 检索词过长或编码无效")
	}
	if err := Validate(params); err != nil {
		return nil, err
	}
	if !filepath.IsAbs(exe) {
		return nil, errors.New("MCP 服务需要可信的绝对路径")
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.Env = []string{}
	if query != "" {
		cmd.Env = append(cmd.Env, "TRACEPILOT_MCP_QUERY="+query)
	}
	for _, k := range []string{"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR"} {
		if v, ok := os.LookupEnv(k); ok {
			cmd.Env = append(cmd.Env, k+"="+v)
		}
	}
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	defer out.Close()
	if err = cmd.Start(); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("MCP 子进程启动失败")
	}
	// 按协议结束时先送 EOF。遇到非法响应立即终止，不等待有问题的服务继续写。
	write, read := json.NewEncoder(in), lines(out)
	request := func(id int, method string, p any) (json.RawMessage, error) {
		msg := fields{"jsonrpc": "2.0", "method": method, "params": p}
		if id != 0 {
			msg["id"] = id
		}
		if write.Encode(msg) != nil {
			return nil, errProtocol
		}
		if id == 0 {
			return nil, nil
		}
		if !read.Scan() {
			return nil, errProtocol
		}
		row, ok := object(read.Bytes())
		if !ok || str(row["jsonrpc"]) != "2.0" || string(row["id"]) != strconv.Itoa(id) ||
			row["error"] != nil || row["result"] == nil {
			return nil, errProtocol
		}
		return row["result"], nil
	}
	data, err := exchange(request, params)
	_ = in.Close()
	if err != nil {
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		cancel()
		_ = cmd.Wait()
		return nil, err
	}
	if err = cmd.Wait(); ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, errors.New("MCP 子进程异常退出")
	}
	return data, nil
}

// exchange 按照协议握手 → 声明就绪 → 发现工具 → 调用工具，三次请求各有独立 id。
func exchange(request func(int, string, any) (json.RawMessage, error), args json.RawMessage) (json.RawMessage, error) {
	init, err := request(1, "initialize", fields{
		"protocolVersion": version, "capabilities": fields{},
		"clientInfo": fields{"name": "tracepilot", "version": "1.0.0"},
	})
	info, ok := object(init)
	caps, _ := object(info["capabilities"])
	if err != nil || !ok || str(info["protocolVersion"]) != version || caps["tools"] == nil {
		return nil, errProtocol
	}
	if _, err = request(0, "notifications/initialized", fields{}); err != nil {
		return nil, err
	}
	list, err := request(2, "tools/list", fields{})
	var l struct {
		Tools []any `json:"tools"`
	}
	var expected any
	if err != nil || json.Unmarshal(list, &l) != nil || len(l.Tools) != 1 || json.Unmarshal(definition, &expected) != nil ||
		!reflect.DeepEqual(expected, l.Tools[0]) {
		return nil, errProtocol
	}
	raw, err := request(3, "tools/call", fields{"name": toolName, "arguments": args})
	if err != nil {
		return nil, err
	}
	var res struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
		IsError bool `json:"isError"`
	}
	if json.Unmarshal(raw, &res) != nil || len(res.Content) != 1 || res.Content[0].Type != "text" {
		return nil, errProtocol
	}
	if res.IsError {
		return nil, errors.New("MCP 知识查询失败")
	}
	data := json.RawMessage(res.Content[0].Text)
	if len(data) > maxResult || !utf8.Valid(data) || !json.Valid(data) {
		return nil, errProtocol
	}
	return data, nil
}
