// Package connectors 把四个只读工具映射到固定 HTTP 路径和 Git 子命令。
package connectors

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"tracepilot/phase1"
)

type Config struct{ Prometheus, Loki, Jaeger, GitDir string }
type Scope struct {
	Service    string
	Start, End time.Time
	Selected   string
	Allowed    map[string]bool
}

func Local() Config {
	return Config{"http://127.0.0.1:18936", "http://127.0.0.1:18937", "http://127.0.0.1:18938", "runtime/monitor-git"}
}
func (s Scope) has(t time.Time) bool { return !t.Before(s.Start) && t.Before(s.End) }
func (s Scope) valid() bool {
	return (s.Service == "gateway" || s.Service == "billing") && !s.Start.IsZero() && s.End.After(s.Start) && s.End.Sub(s.Start) <= 30*time.Minute
}
func failed(code string) phase1.ToolResult {
	return phase1.ToolResult{Code: code, Items: []phase1.Item{}}
}
func good() phase1.ToolResult { return phase1.ToolResult{OK: true, Items: []phase1.Item{}} }

var traceID = regexp.MustCompile(`^[0-9a-f]{32}$`)
var word = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,80}$`)
var badResponse = errors.New("数据源响应无效")
var unavailable = errors.New("数据源暂不可用")
var httpClient = &http.Client{Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

// 读取固定来源，响应大小和超时同时设限，不把原始错误、地址或凭据回传模型。
func get(ctx context.Context, base, path string, v url.Values, dst any) error {
	u, err := url.Parse(base)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Scheme != "https" && u.Scheme != "http") {
		return unavailable
	}
	u.Path = strings.TrimRight(u.Path, "/") + path
	u.RawQuery = v.Encode()
	req, err := http.NewRequestWithContext(ctx, "GET", u.String(), nil)
	if err != nil {
		return unavailable
	}
	r, err := httpClient.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return unavailable
	}
	defer r.Body.Close()
	if r.StatusCode == 404 && strings.HasPrefix(path, "/api/traces/") {
		return nil
	}
	if r.StatusCode != 200 {
		return unavailable
	}
	if dst == nil {
		return nil
	}
	const limit = 1 << 20
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil || len(data) > limit || !utf8.Valid(data) || json.Unmarshal(data, dst) != nil {
		return badResponse
	}
	return nil
}

func (c Config) Health(ctx context.Context) map[string]string {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	type check struct {
		name string
		err  error
	}
	ch := make(chan check, 4)
	for k, p := range map[string][2]string{"prometheus": {c.Prometheus, "/-/ready"}, "loki": {c.Loki, "/ready"}, "jaeger": {c.Jaeger, "/api/services"}} {
		go func() { ch <- check{k, get(ctx, p[0], p[1], nil, nil)} }()
	}
	go func() { _, err := git(ctx, c.GitDir, "rev-parse", "--git-dir"); ch <- check{"git", err} }()
	out := map[string]string{}
	for range 4 {
		res := <-ch
		out[res.name] = "ok"
		if res.err != nil {
			out[res.name] = "unavailable"
		}
	}
	return out
}

// 校验扁平参数，遇到重复键、未知字段、null 或类型错误均拒绝。
func valid(raw string, fields map[string]any) bool {
	if len(raw) > 4096 || !utf8.ValidString(raw) || !json.Valid([]byte(raw)) {
		return false
	}
	d := json.NewDecoder(strings.NewReader(raw))
	if tok, _ := d.Token(); tok != json.Delim('{') {
		return false
	}
	for d.More() {
		key, _ := d.Token()
		k, ok := key.(string)
		if !ok || fields[k] == nil {
			return false
		}
		var b json.RawMessage
		if d.Decode(&b) != nil || bytes.Equal(b, []byte("null")) || json.Unmarshal(b, fields[k]) != nil {
			return false
		}
		delete(fields, k)
	}
	return len(fields) == 0
}
func oneOf(x string, values ...string) bool { return slices.Contains(values, x) }

// ChangeArgs 让监控查询和教学快照使用相同的参数白名单。
func ChangeArgs(raw string) (a string, n int, ok bool) {
	ok = valid(raw, map[string]any{"kind": &a, "limit": &n}) && oneOf(a, "deployment", "config", "feature_flag", "all") && n >= 1 && n <= 10
	return
}

// MetricArgs 让监控查询和教学快照使用相同的参数白名单。
func MetricArgs(raw string) (a, b string, n int, ok bool) {
	ok = valid(raw, map[string]any{"metric": &a, "group_by": &b, "step_seconds": &n}) &&
		oneOf(a, "request_p99_ms", "first_byte_p99_ms", "http_5xx_ratio", "upstream_429_ratio", "db_pool_usage_ratio") &&
		oneOf(b, "service", "instance", "version", "provider") && (n == 15 || n == 60 || n == 300)
	return
}

func (c Config) Execute(ctx context.Context, s Scope, call phase1.ToolCall) (phase1.ToolResult, error) {
	if ctx.Err() != nil {
		return failed("CANCELLED"), ctx.Err()
	}
	if !s.valid() {
		return failed("FORBIDDEN"), nil
	}
	if call.Type != "function" {
		return failed("UNKNOWN_TOOL"), nil
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	raw := call.Function.Arguments
	var a, b string
	var n int
	var out phase1.ToolResult
	var err error
	switch call.Function.Name {
	case "query_metrics":
		a, b, n, ok := MetricArgs(raw)
		if !ok {
			return failed("INVALID_ARGUMENTS"), nil
		}
		out, err = c.metrics(ctx, s, a, b, n)
	case "search_logs":
		if !valid(raw, map[string]any{"signal": &a, "scope": &b, "limit": &n}) || !oneOf(a, "http_5xx", "upstream_timeout", "pool_wait_timeout", "upstream_429", "error") || !oneOf(b, "service", "selected_request") || n < 1 || n > 20 {
			return failed("INVALID_ARGUMENTS"), nil
		}
		if b == "selected_request" && !traceID.MatchString(s.Selected) {
			return failed("FORBIDDEN"), nil
		}
		out, err = c.logs(ctx, s, a, b, n)
	case "get_trace":
		if !valid(raw, map[string]any{"trace_id": &a, "view": &b}) || !traceID.MatchString(a) || !oneOf(b, "critical_path", "failed_spans", "summary") {
			return failed("INVALID_ARGUMENTS"), nil
		}
		if a != s.Selected && !s.Allowed[a] {
			return failed("FORBIDDEN"), nil
		}
		out, err = c.trace(ctx, s, a, b)
	case "list_changes":
		a, n, ok := ChangeArgs(raw)
		if !ok {
			return failed("INVALID_ARGUMENTS"), nil
		}
		out, err = c.changes(ctx, s, a, n)
	default:
		return failed("UNKNOWN_TOOL"), nil
	}
	if err != nil {
		return failed("SOURCE_UNAVAILABLE"), err
	}
	return out, nil
}
