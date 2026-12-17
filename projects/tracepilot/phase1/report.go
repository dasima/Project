package phase1

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strings"
	"unicode/utf8"
)

// strictObject 用于本课的扁平 JSON。encoding/json 默认接受重复键、忽略陌生字段，
// 也可能把 null 留在零值。对来自模型的工具参数和报告，我们需要更严格的边界。
func strictObject(text string, fields map[string]any) error {
	bad := errors.New("预期一个字段完整、无重复和额外字段、类型正确的 JSON 对象")
	d := json.NewDecoder(strings.NewReader(text))
	if token, err := d.Token(); err != nil || token != json.Delim('{') {
		return bad
	}
	found := map[string]bool{}
	for d.More() {
		token, err := d.Token()
		key, ok := token.(string)
		if err != nil || !ok || found[key] || fields[key] == nil {
			return bad
		}
		var raw json.RawMessage
		if d.Decode(&raw) != nil || bytes.Equal(raw, []byte("null")) || json.Unmarshal(raw, fields[key]) != nil {
			return bad
		}
		found[key] = true
	}
	if token, err := d.Token(); err != nil || token != json.Delim('}') || len(found) != len(fields) || d.Decode(new(any)) != io.EOF {
		return bad
	}
	return nil
}

// checkReport 先验结构，再验引用，最后检查本课特定的 504 证据条件。
// 它能阻止跨请求拼接和伪造引用，不能证明任意自然语言结论正确。
func checkReport(content string, observed map[string]Item, selected string) (Report, error) {
	var r Report
	if err := strictObject(content, map[string]any{
		"status": &r.Status, "summary": &r.Summary, "next_check": &r.NextCheck,
		"refs": &r.Refs, "alternatives": &r.Alternatives,
	}); err != nil {
		return Report{}, err
	}
	validText := func(v string, max int) bool { return strings.TrimSpace(v) != "" && utf8.RuneCountInString(v) <= max }
	if (r.Status != "hypothesis" && r.Status != "insufficient") || !validText(r.Summary, 600) || !validText(r.NextCheck, 300) || len(r.Refs) > 12 || len(r.Alternatives) > 4 {
		return Report{}, errors.New("状态、摘要、核查建议或数组长度不符合报告协议")
	}
	for j, s := range r.Alternatives {
		if !validText(s, 200) || slices.Contains(r.Alternatives[:j], s) {
			return Report{}, errors.New("备选原因无效或重复")
		}
	}
	trace := selected
	hasLog, hasFailure := false, false
	for j, id := range r.Refs {
		item, ok := observed[id]
		if !ok || slices.Contains(r.Refs[:j], id) {
			return Report{}, errors.New("引用了未读或重复的证据")
		}
		if r.Status == "insufficient" {
			continue
		}
		if trace == "" {
			trace = item.TraceID
		}
		if trace == "" || item.TraceID != trace {
			return Report{}, errors.New("引用与本次请求不匹配")
		}
		if strings.HasPrefix(id, "L") && matchesSignal(item.Text, "upstream_timeout") {
			hasLog = true
		}
		if strings.HasPrefix(id, "T") && spanField(item.Text, "status") == "DEADLINE_EXCEEDED" {
			hasFailure = true
		}
	}
	if r.Status == "hypothesis" && (!hasLog || !hasFailure) {
		return Report{}, errors.New("本例提出超时假设需要同一请求的超时日志和失败调用链")
	}
	return r, nil
}
