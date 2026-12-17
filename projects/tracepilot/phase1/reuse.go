package phase1

// 后续阶段复用第一课的工具边界与证据校验，旧入口继续独立运行。
func Prompt() string { return systemPrompt }

func Execute(f Fixture, call ToolCall, allowed map[string]bool) ToolResult {
	return runTool(f, call, allowed)
}

func Verify(content string, observed map[string]Item, selected string) (Report, error) {
	return checkReport(content, observed, selected)
}

func ValidateBatch(calls []ToolCall, seen map[string]bool) error {
	return checkBatch(calls, seen)
}

// 保留原始 JSON 做严格校验，防止二次编码时丢掉重复键或额外字段。
func ValidateReportShape(content string) error {
	var r Report
	return strictObject(content, map[string]any{
		"status": &r.Status, "summary": &r.Summary, "next_check": &r.NextCheck,
		"refs": &r.Refs, "alternatives": &r.Alternatives,
	})
}
