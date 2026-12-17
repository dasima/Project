package phase1

import (
	_ "embed"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// 这段 JSON 只告诉模型“可用工具长什么样”。模型仍可能返回错误参数，
// 因此下面两个 Go 函数会在读取任何数据之前独立校验参数和权限。
//
//go:embed tools.json
var toolSchemas []byte

// runTool 只分派显式注册的函数。错误只回填固定代码，不暴露参数或内部错误。
func runTool(f Fixture, call ToolCall, allowed map[string]bool) ToolResult {
	if call.Type != "function" {
		return toolError("UNKNOWN_TOOL")
	}
	switch call.Function.Name {
	case "search_logs":
		return searchLogs(f, call.Function.Arguments)
	case "get_trace":
		return getTrace(f, call.Function.Arguments, allowed)
	default:
		return toolError("UNKNOWN_TOOL")
	}
}

func toolError(code string) ToolResult {
	return ToolResult{Code: code, Items: []Item{}}
}

func searchLogs(f Fixture, arguments string) ToolResult {
	var signal, scope string
	var limit int
	err := strictObject(arguments, map[string]any{
		"signal": &signal, "scope": &scope, "limit": &limit,
	})
	signals := []string{"http_5xx", "upstream_timeout", "pool_wait_timeout", "upstream_429", "error"}
	if err != nil || !slices.Contains(signals, signal) || limit < 1 || limit > 20 ||
		(scope != "selected_request" && scope != "service") {
		return toolError("INVALID_ARGUMENTS")
	}
	// 未选定请求时，不允许悄悄放宽到整个服务。
	if scope == "selected_request" && f.Selected == "" {
		return toolError("FORBIDDEN")
	}
	result := ToolResult{OK: true, Items: []Item{}}
	for _, item := range f.Logs {
		if scope == "selected_request" && item.TraceID != f.Selected {
			continue
		}
		if !matchesSignal(item.Text, signal) {
			continue
		}
		// 只有发现第 limit+1 条匹配记录，才能断言确实发生了截断。
		if len(result.Items) == limit {
			result.Truncated = true
			break
		}
		result.Items = append(result.Items, item)
	}
	return result
}

// 以下规则对应教学快照的空格分隔格式。真实接入时由受控查询模板替代。
var serverError = regexp.MustCompile(`^(status|http\.status_code)=5[0-9]{2}$`)

func matchesSignal(text, signal string) bool {
	for _, field := range strings.Fields(strings.ToLower(text)) {
		switch signal {
		case "http_5xx":
			if serverError.MatchString(field) || field == "http_5xx" {
				return true
			}
		case "upstream_429":
			if field == "upstream_status=429" || field == "upstream_429" {
				return true
			}
		case "error":
			if field == "error" || field == "level=error" || field == "status=error" ||
				serverError.MatchString(field) || field == "upstream_timeout" || field == "pool_wait_timeout" {
				return true
			}
		default:
			if field == signal || field == "event="+signal {
				return true
			}
		}
	}
	return false
}

var traceAlias = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func getTrace(f Fixture, arguments string, allowed map[string]bool) ToolResult {
	var id, view string
	err := strictObject(arguments, map[string]any{"trace_id": &id, "view": &view})
	if err != nil || !traceAlias.MatchString(id) ||
		!slices.Contains([]string{"critical_path", "failed_spans", "summary"}, view) {
		return toolError("INVALID_ARGUMENTS")
	}
	// 请求号符合格式不等于有权读取。允许集合由调用循环维护。
	if !allowed[id] {
		return toolError("FORBIDDEN")
	}
	result := ToolResult{OK: true, Items: []Item{}}
	longest := -1
	for _, item := range f.Traces {
		if item.TraceID != id {
			continue
		}
		switch view {
		case "critical_path":
			// 教学快照已按关键路径顺序排列，无需从并行跨度重建依赖关系。
			result.Items = append(result.Items, item)
		case "failed_spans":
			status := spanField(item.Text, "status")
			if status != "" && status != "OK" && status != "UNSET" {
				result.Items = append(result.Items, item)
			}
		case "summary":
			// 直接引用耗时最长的原始跨度，保留证据编号。缺失耗时不参与比较。
			ms, err := strconv.Atoi(spanField(item.Text, "duration_ms"))
			if err == nil && ms > longest {
				longest = ms
				result.Items = []Item{item}
			}
		}
	}
	return result
}

func spanField(text, key string) string {
	for _, field := range strings.Fields(text) {
		if value, ok := strings.CutPrefix(field, key+"="); ok {
			return value
		}
	}
	return ""
}
