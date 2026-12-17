package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

const valid = `{"topic":"latency","document_type":"all","top_k":2}`

// 子进程通过同一个测试二进制启动，全程使用实际的 stdin/stdout 管道。
func TestStdioChild(t *testing.T) {
	if len(os.Args) < 3 || os.Args[len(os.Args)-2] != "--" {
		return
	}
	switch os.Args[len(os.Args)-1] {
	case "stall":
		time.Sleep(20 * time.Second)
		os.Exit(2)
	case "wrong-id":
		fmt.Println(`{"jsonrpc":"2.0","id":5,"result":{}}`)
		os.Exit(0)
	case "search":
		err := Serve(t.Context(), os.Stdin, os.Stdout, func(ctx context.Context, p json.RawMessage) (json.RawMessage, error) {
			if os.Getenv("TRACEPILOT_KEY") != "" || os.Getenv("DATABASE_URL") != "" || os.Getenv("HTTP_PROXY") != "" {
				return nil, errors.New("不应继承模型或数据库凭据")
			}
			return json.Marshal(fields{"query": os.Getenv("TRACEPILOT_MCP_QUERY"), "arguments": p, "pid": os.Getpid()})
		})
		if err != nil {
			os.Exit(2)
		}
		os.Exit(0)
	}
}

func TestMCPSubprocess(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"TRACEPILOT_KEY", "DATABASE_URL", "HTTP_PROXY", "TRACEPILOT_MCP_QUERY"} {
		t.Setenv(k, "private")
	}
	args := []string{"-test.run=^TestStdioChild$", "--", "search"}
	for _, query := range []string{"", "首字节 504\nprovider=atlas"} {
		var reply json.RawMessage
		if query == "" {
			reply, err = Call(t.Context(), exe, args, json.RawMessage(valid))
		} else {
			reply, err = CallWithQuery(t.Context(), exe, args, json.RawMessage(valid), query)
		}
		var item struct {
			PID       int
			Query     string
			Arguments json.RawMessage
		}
		if err != nil || json.Unmarshal(reply, &item) != nil || item.PID == os.Getpid() || item.PID == 0 || item.Query != query || string(item.Arguments) != valid {
			t.Fatalf("MCP 子进程未安全回填结果 %s, %v", reply, err)
		}
	}
	args[2] = "wrong-id"
	if _, err := Call(t.Context(), exe, args, json.RawMessage(valid)); !errors.Is(err, errProtocol) {
		t.Fatal("未拒绝错误响应编号", err)
	}
	args[2] = "stall"
	ctx, cancel := context.WithTimeout(t.Context(), 250*time.Millisecond)
	defer cancel()
	started := time.Now()
	if _, err := Call(ctx, exe, args, json.RawMessage(valid)); !errors.Is(err, context.DeadlineExceeded) || time.Since(started) > 3*time.Second {
		t.Fatal("超时后未停止子进程", err)
	}
}

func TestToolDefinitionMatchesDesign(t *testing.T) {
	b, err := os.ReadFile("../../design/contracts/tools.json")
	if err != nil {
		t.Fatal(err)
	}
	var all []struct {
		Function fields `json:"function"`
	}
	var actual fields
	if json.Unmarshal(b, &all) != nil || json.Unmarshal(definition, &actual) != nil || len(all) == 0 {
		t.Fatal("定义文件损坏")
	}
	f := all[len(all)-1].Function
	f["inputSchema"] = f["parameters"]
	delete(f, "parameters")
	if !reflect.DeepEqual(f, actual) {
		t.Fatal("MCP 定义与原生工具不一致")
	}
}

func TestToolValidation(t *testing.T) {
	for _, bad := range []string{
		`{}`, `null`, `[]`, valid + valid, valid + "not-json", strings.Repeat(" ", 4096) + valid,
		strings.Replace(valid, `"latency"`, `"admin"`, 1),
		strings.Replace(valid, `"all"`, `"invalid"`, 1),
		strings.Replace(valid, `"top_k"`, `"TOP_K"`, 1),
		strings.Replace(valid, `"top_k"`, `"top_k":1,"top_k"`, 1),
		strings.Replace(valid, `"top_k"`, `"service":"outside","top_k"`, 1),
		strings.Replace(valid, "2", "0", 1), strings.Replace(valid, "2", "6", 1),
		strings.Replace(valid, "2", "1.5", 1), strings.Replace(valid, "2", `"2"`, 1),
	} {
		if err := Validate(json.RawMessage(bad)); err == nil {
			t.Errorf("放行了无效参数 %.120s", bad)
		}
	}
	for _, query := range []string{strings.Repeat("A", 8193), "a\x00b", "\xff"} {
		if _, err := CallWithQuery(t.Context(), "", nil, json.RawMessage(valid), query); err == nil || !strings.Contains(err.Error(), "检索词") {
			t.Errorf("未拒绝越界检索词 %v", err)
		}
	}
	if _, err := Call(t.Context(), "relative", nil, json.RawMessage(valid)); err == nil {
		t.Fatal("不接受相对路径")
	}
}

func TestServerProtocol(t *testing.T) {
	req := []string{
		`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":"init","method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"search_knowledge","arguments":{"topic":"other","document_type":"all","top_k":9}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"write_file","arguments":` + valid + `}}`,
		`{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"search_knowledge","arguments":` + valid + `}}`,
		`{"jsonrpc":"2.0","id":7,"method":"ping"}`,
		`{"jsonrpc":"2.0","id":8,"method":"resources/read"}`,
		`{"jsonrpc":"2.0","id":9,"id":9,"method":"ping"}`,
		`{}junk`,
	}
	var out bytes.Buffer
	calls := 0
	err := Serve(t.Context(), strings.NewReader(strings.Join(req, "\n")), &out, func(_ context.Context, p json.RawMessage) (json.RawMessage, error) {
		calls++
		return nil, errors.New("never-echo-this-secret")
	})
	if err != nil || calls != 1 || strings.Contains(out.String(), "never-echo-this-secret") {
		t.Fatalf("服务端边界失效 %v %s", err, out.String())
	}
	rows := strings.Split(strings.TrimSpace(out.String()), "\n")
	codes := []int{-32002, 0, -32002, 0, -32602, -32602, 0, 0, -32601, -32600, -32700}
	if len(rows) != len(codes) {
		t.Fatalf("通知或响应数量错误 %d", len(rows))
	}
	for i, row := range rows {
		var res struct {
			Error  struct{ Code int }
			Result json.RawMessage
		}
		if json.Unmarshal([]byte(row), &res) != nil || res.Error.Code != codes[i] || (res.Result != nil) != (codes[i] == 0) {
			t.Errorf("第 %d 个响应错误 %s", i+1, row)
		}
	}
	if !strings.Contains(rows[6], `"isError":true`) || !strings.Contains(rows[6], "SEARCH_FAILED") {
		t.Fatal("未返回工具错误")
	}
	if !strings.Contains(rows[1], `"id":"init"`) {
		t.Fatal("字符串 ID 丢失")
	}
}

func TestResponseAndLineLimits(t *testing.T) {
	call := []byte(`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_knowledge","arguments":` + valid + `}}`)
	s := server{ready: true}
	for _, payload := range []string{`"` + strings.Repeat("x", maxResult) + `"`, "bad-json"} {
		res := s.dispatch(t.Context(), call, func(context.Context, json.RawMessage) (json.RawMessage, error) { return json.RawMessage(payload), nil })
		if res["result"].(fields)["isError"] != true {
			t.Fatal("不应回填无效内容")
		}
	}
	var out bytes.Buffer
	if err := Serve(t.Context(), strings.NewReader(strings.Repeat("a", maxLine+1)), &out, func(context.Context, json.RawMessage) (json.RawMessage, error) { return nil, nil }); err == nil {
		t.Fatal("输入行过长")
	}
}
