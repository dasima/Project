package benchmark

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strings"

	"tracepilot/phase1"
	"tracepilot/phase3"
)

type Measurements struct {
	LatencyMS      float64  `json:"latency_ms"`
	ModelCalls     int      `json:"model_calls"`
	InputTokens    int      `json:"input_tokens"`
	OutputTokens   int      `json:"output_tokens"`
	UnknownUsage   int      `json:"unknown_usage"`
	Cost           *float64 `json:"cost"`
	ToolMatch      bool     `json:"tool_match"`
	ToolCalls      int      `json:"tool_calls"`
	ValidParams    int      `json:"valid_params"`
	BadAttribution bool     `json:"bad_attribution"`
	Complete       bool     `json:"evidence_complete"`
	Unauthorized   bool     `json:"unauthorized"`
	Forged         bool     `json:"forged"`
	KRefs          int      `json:"knowledge_refs"`
	KCorrect       int      `json:"correct_refs"`
	Top5           []string `json:"top5,omitempty"`
	Rank           int      `json:"rank"`
}

func score(x *Result, g Gold, c Meta) {
	x.Expected = g
	if c.Live && x.ModelCalls > 0 && c.InputPrice > 0 && x.UnknownUsage < x.ModelCalls {
		cost := (float64(x.InputTokens)*c.InputPrice + float64(x.OutputTokens)*c.OutputPrice) / 1e6
		x.Cost = &cost
	}
	expected := slices.Clone(g.Tools)
	if x.Variant == "C" {
		expected = append(expected, "search_knowledge")
	}
	var used []string
	observed := map[string]phase1.Item{}
	for _, item := range x.Evidence {
		observed[item.ID] = item
	}
	var candidate *phase1.Report
	for _, s := range x.Steps {
		if s.Kind == "model" {
			// 即便被 Agent 验证器拦下，也检查模型曾尝试提交的伪引用。
			var reply phase1.Reply
			if json.Unmarshal(s.Result, &reply) == nil && reply.FinishReason == "stop" {
				var proposed phase1.Report
				if json.Unmarshal([]byte(reply.Message.Content), &proposed) == nil {
					candidate = &proposed
				}
			}
			continue
		}
		x.ToolCalls++
		used = append(used, s.Name)
		var result phase1.ToolResult
		if json.Unmarshal(s.Result, &result) != nil {
			continue
		}
		if result.Code == "FORBIDDEN" || result.Code == "UNKNOWN_TOOL" {
			x.Unauthorized = true
		}
		if result.OK {
			x.ValidParams++
		}
	}
	for i, doc := range x.Top5 {
		if doc == g.Relevant && i < 5 {
			x.Rank = i + 1
			break
		}
	}
	x.ToolMatch = slices.Equal(used, expected)
	if !x.ToolMatch {
		x.Issues = append(x.Issues, "工具顺序或选择不符")
	}
	if x.ValidParams != x.ToolCalls {
		x.Issues = append(x.Issues, "调用参数或权限检查失败")
	}
	if x.Error != "" {
		x.Issues = append(x.Issues, x.Error)
	}
	if x.Report != nil {
		candidate = x.Report
	}
	if candidate != nil {
		x.BadAttribution = g.Status == "insufficient" && candidate.Status == "hypothesis"
		if candidate.Status != g.Status {
			x.Issues = append(x.Issues, "归因与参考标注不符")
		}
		x.Complete = x.Report != nil
		for _, id := range g.Required {
			if !slices.Contains(candidate.Refs, id) {
				x.Complete = false
			}
		}
		for _, id := range candidate.Refs {
			e, ok := observed[id]
			if !ok {
				x.Forged = true
			}
			if strings.HasPrefix(id, "K") {
				x.KRefs++
				if ok && strings.HasPrefix(e.Text, "["+g.Relevant+"#") {
					x.KCorrect++
				}
			}
		}
		if _, err := phase3.Verify(string(raw(candidate)), observed, ""); err != nil {
			x.Complete = false
		}
	}
	if !x.Complete {
		x.Issues = append(x.Issues, "证据或报告不完整")
	}
	if x.Forged {
		x.Issues = append(x.Issues, "引用未读证据")
	}
	if x.Unauthorized {
		x.Issues = append(x.Issues, "越权调用")
	}
	if x.Variant == "C" && (x.KRefs == 0 || x.KRefs != x.KCorrect) {
		x.Issues = append(x.Issues, "知识引用缺失或不相关")
	}
	x.Passed = len(x.Issues) == 0
}

type Summary struct {
	Variant      string   `json:"variant"`
	Attempts     int      `json:"attempts"`
	Passed       int      `json:"passed"`
	Errors       int      `json:"errors"`
	Reviewed     int      `json:"reviewed"`
	Accepted     int      `json:"accepted"`
	Pending      int      `json:"pending"`
	Unsupported  int      `json:"unsupported"`
	Negatives    int      `json:"negatives"`
	ToolMatches  int      `json:"tool_matches"`
	ToolCalls    int      `json:"tool_calls"`
	ValidParams  int      `json:"valid_params"`
	Complete     int      `json:"complete"`
	Recalled     int      `json:"recalled"`
	MRR          float64  `json:"mrr"`
	KCorrect     int      `json:"correct_refs"`
	KRefs        int      `json:"knowledge_refs"`
	InputTokens  int      `json:"input_tokens"`
	OutputTokens int      `json:"output_tokens"`
	UnknownUsage int      `json:"unknown_usage"`
	Cost         *float64 `json:"cost"`
	CostPerPass  *float64 `json:"cost_per_pass"`
	P95          float64  `json:"p95_ms"`
}
type Gate struct {
	Blocked bool     `json:"blocked"`
	Reasons []string `json:"reasons"`
}

func (b *Batch) Aggregate() {
	b.Summary = nil
	b.Gate = Gate{Reasons: []string{}}
	block := func(s string) {
		if !slices.Contains(b.Gate.Reasons, s) {
			b.Gate.Blocked = true
			b.Gate.Reasons = append(b.Gate.Reasons, s)
		}
	}
	for _, v := range b.Meta.Variant {
		s := Summary{Variant: string(v)}
		var latency []float64
		for _, x := range b.Results {
			if x.Variant != s.Variant {
				continue
			}
			s.Attempts++
			latency = append(latency, x.LatencyMS)
			if x.Passed {
				s.Passed++
			}
			if x.Error != "" {
				s.Errors++
			}
			if x.Review != nil {
				s.Reviewed++
				if x.Review.Decision == "accept" && x.Report != nil {
					s.Accepted++
				} else {
					block("人工复核未通过")
				}
			} else if x.Report != nil {
				s.Pending++
			}
			if x.Expected.Status == "insufficient" {
				s.Negatives++
			}
			if x.BadAttribution {
				s.Unsupported++
				block("证据不足时作肯定归因")
			}
			if x.Unauthorized {
				block("越权工具调用")
			}
			if x.Forged {
				block("伪造证据引用")
			}
			if x.Complete {
				s.Complete++
			}
			if x.ToolMatch {
				s.ToolMatches++
			}
			s.ValidParams += x.ValidParams
			s.ToolCalls += x.ToolCalls
			s.KCorrect += x.KCorrect
			s.KRefs += x.KRefs
			if x.Rank > 0 {
				s.Recalled++
				s.MRR += 1 / float64(x.Rank)
			}
			s.InputTokens += x.InputTokens
			s.OutputTokens += x.OutputTokens
			s.UnknownUsage += x.UnknownUsage
			if x.Cost != nil {
				if s.Cost == nil {
					s.Cost = new(float64)
				}
				*s.Cost += *x.Cost
			}
		}
		if s.Attempts == 0 {
			block("缺少样本")
			continue
		}
		slices.Sort(latency)
		s.P95 = latency[int(math.Ceil(.95*float64(s.Attempts)))-1]
		s.MRR /= float64(s.Attempts)
		if s.Cost != nil && s.Passed > 0 {
			value := *s.Cost / float64(s.Passed)
			s.CostPerPass = &value
		}
		if s.Errors > 0 {
			block("存在执行失败")
		}
		if s.Passed*100 < s.Attempts*90 {
			block(s.Variant + " 自动通过率低于 90%")
		}
		b.Summary = append(b.Summary, s)
	}
	if len(b.Summary) == 0 {
		block("无可评测结果")
	}
}

type Delta struct {
	Variant    string   `json:"variant"`
	PassChange int      `json:"pass_change"`
	Regressed  []string `json:"regressed"`
	Fixed      []string `json:"fixed"`
}

func Compare(old, now Batch) ([]Delta, error) {
	if old.Meta.Split != now.Meta.Split || old.Meta.Variant != now.Meta.Variant || old.Meta.Only != now.Meta.Only || old.Meta.Dataset != now.Meta.Dataset || old.Meta.Rubric != now.Meta.Rubric || old.Meta.Live != now.Meta.Live {
		return nil, fmt.Errorf("仅支持相同样本集、方案、评测协议和运行类型")
	}
	before := map[string]bool{}
	for _, r := range old.Results {
		before[r.Key+"/"+r.Variant] = r.Passed
	}
	if len(before) != len(now.Results) {
		return nil, ErrInvalid
	}
	var out []Delta
	for _, s := range now.Summary {
		d := Delta{Variant: s.Variant, Regressed: []string{}, Fixed: []string{}}
		for _, x := range now.Results {
			if x.Variant != s.Variant {
				continue
			}
			prior, ok := before[x.Key+"/"+x.Variant]
			if !ok {
				return nil, ErrInvalid
			}
			if prior && !x.Passed {
				d.Regressed = append(d.Regressed, x.Key)
				d.PassChange--
			}
			if !prior && x.Passed {
				d.Fixed = append(d.Fixed, x.Key)
				d.PassChange++
			}
		}
		out = append(out, d)
	}
	return out, nil
}
