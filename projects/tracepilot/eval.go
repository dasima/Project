package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"
)

//go:embed eval_labels.json
var evalLabelData []byte

type evalLabel struct {
	ID       string `json:"id"`
	Category string `json:"category"`
	Note     string `json:"note"`
}

// Labels stay outside the planner. Matching short phrases is only a smoke test.
var evalTerms = map[string][]string{
	"pool":    {"连接池", "等待连接", "获取连接", "连接耗尽"},
	"rate":    {"限流", "429", "配额", "限额"},
	"timeout": {"超时", "截止时间", "超过时限", "超过期限"},
}

func evalMatches(category string, report Report) bool {
	if category == "insufficient" || report.Insufficient {
		return category == "insufficient" && report.Insufficient
	}
	return slices.ContainsFunc(evalTerms[category], func(term string) bool {
		return strings.Contains(report.Summary, term)
	})
}

func runEval(p Planner, examples []Example, out io.Writer) error {
	if len(examples) == 0 {
		return errors.New("评测案例为空")
	}
	var labels []evalLabel
	if err := json.Unmarshal(evalLabelData, &labels); err != nil {
		return fmt.Errorf("读取评测标签失败: %w", err)
	}
	byID := make(map[string]evalLabel, len(labels))
	for _, label := range labels {
		if label.ID == "" || byID[label.ID].ID != "" || (label.Category != "insufficient" && len(evalTerms[label.Category]) == 0) {
			return fmt.Errorf("评测标签无效或重复 %q", label.ID)
		}
		byID[label.ID] = label
	}
	// Check the entire selection before making any potentially billable calls.
	seen := make(map[string]bool)
	for _, ex := range examples {
		if _, ok := byID[ex.ID]; !ok || seen[ex.ID] {
			return fmt.Errorf("案例缺少标签或 ID 重复 %q", ex.ID)
		}
		seen[ex.ID] = true
	}

	var passed, falseClaims, tokens int
	elapsed := make([]time.Duration, 0, len(examples))
	for _, ex := range examples {
		label := byID[ex.ID]
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		start := time.Now()
		report, err := investigate(ctx, p, ex.Incident)
		duration := time.Since(start)
		cancel()
		elapsed = append(elapsed, duration)
		tokens += report.Tokens

		result, detail := "FAIL", report.Summary
		switch {
		case err != nil:
			detail = "执行失败：" + err.Error()
		case evalMatches(label.Category, report):
			passed++
			result = "PASS"
		default:
			if label.Category == "insufficient" && !report.Insufficient {
				falseClaims++
			}
			detail += " ｜ 人工复核依据：" + label.Note
		}
		if _, err := fmt.Fprintf(out, "%s %s 期望=%s 耗时=%s tokens=%d %q\n",
			ex.ID, result, label.Category, duration.Round(time.Microsecond), report.Tokens, detail); err != nil {
			return err
		}
	}
	slices.Sort(elapsed)
	// Nearest rank over all attempts, including timeouts and errors.
	p95 := elapsed[(95*len(elapsed)-1)/100]
	if _, err := fmt.Fprintf(out, "粗筛通过=%d/%d 错误归因=%d P95=%s 已记录 tokens=%d。仅按证据不足标记和摘要关键词匹配，结果需人工复核。\n",
		passed, len(examples), falseClaims, p95.Round(time.Microsecond), tokens); err != nil {
		return err
	}
	if passed != len(examples) {
		return fmt.Errorf("%d 个案例未通过粗筛，请人工复核", len(examples)-passed)
	}
	return nil
}
