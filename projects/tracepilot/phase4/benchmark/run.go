package benchmark

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"tracepilot/phase1"
	"tracepilot/phase2"
	"tracepilot/phase3"
	"tracepilot/phase3/knowledge"
)

const MaxPromptBytes = 4096

type Config struct {
	// 仅由本机调用者传入。导出或持久化的配置只保留 Meta.Prompt 指纹。
	SystemPrompt string  `json:"-"`
	Split        string  `json:"split"`
	Variant      string  `json:"variant"`
	Revision     string  `json:"revision"`
	Only         string  `json:"only,omitempty"`
	InputPrice   float64 `json:"input_price"`
	OutputPrice  float64 `json:"output_price"`
	Currency     string  `json:"currency"`
}
type Meta struct {
	Config
	Model   string `json:"model"`
	Live    bool   `json:"live"`
	Judge   string `json:"judge,omitempty"`
	Prompt  string `json:"prompt"`
	Corpus  string `json:"corpus"`
	Rubric  string `json:"rubric"`
	Dataset int    `json:"dataset"`
	Parent  string `json:"parent,omitempty"`
}
type Result struct {
	Key      string         `json:"key"`
	Variant  string         `json:"variant"`
	Question string         `json:"question"`
	Split    string         `json:"split"`
	Passed   bool           `json:"passed"`
	Issues   []string       `json:"issues"`
	Error    string         `json:"error,omitempty"`
	Steps    []phase2.Step  `json:"steps"`
	Evidence []phase1.Item  `json:"evidence"`
	Report   *phase1.Report `json:"report,omitempty"`
	Expected Gold           `json:"expected"`
	Review   *Review        `json:"review,omitempty"`
	Judgment *Judgment      `json:"judgment,omitempty"`
	Measurements
}
type Review struct {
	Key      string    `json:"key"`
	Variant  string    `json:"variant"`
	Decision string    `json:"decision"`
	Note     string    `json:"note"`
	Reviewer string    `json:"reviewer,omitempty"`
	At       time.Time `json:"at"`
}
type Batch struct {
	ID      string    `json:"id"`
	Created time.Time `json:"created"`
	Meta    Meta      `json:"config"`
	Results []Result  `json:"results"`
	Summary []Summary `json:"summary"`
	Gate    Gate      `json:"gate"`
}

var ErrInvalid = errors.New("评测配置或样本编号无效")

func (c *Config) init() error {
	if s := c.SystemPrompt; s != "" && (len(s) > MaxPromptBytes || !utf8.ValidString(s) || strings.TrimSpace(s) == "" || strings.ContainsRune(s, 0)) {
		return ErrInvalid
	}
	if c.Split == "" {
		c.Split = "all"
	}
	if c.Variant == "" {
		c.Variant = "ABC"
	}
	if c.Revision == "" {
		c.Revision = "fixed"
	}
	if c.Currency == "" {
		c.Currency = "CNY"
	}
	if !slices.Contains([]string{"dev", "holdout", "all"}, c.Split) || !slices.Contains([]string{"A", "B", "C", "AB", "AC", "BC", "ABC"}, c.Variant) || !slices.Contains([]string{"legacy", "fixed"}, c.Revision) || !slices.Contains([]string{"CNY", "USD"}, c.Currency) {
		return ErrInvalid
	}
	for _, v := range []float64{c.InputPrice, c.OutputPrice} {
		if math.IsNaN(v) || v < 0 || v > 1e7 {
			return ErrInvalid
		}
	}
	if (c.InputPrice == 0) != (c.OutputPrice == 0) {
		return ErrInvalid
	}
	return nil
}
func raw(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}
func fingerprint(v any) string { return fmt.Sprintf("%x", sha256.Sum256(raw(v)))[:16] }

// Execute 在每题和方案间重置对话与预算。nil 使用本地脚本。外部模型只由 CLI 显式注入。
func Execute(ctx context.Context, c Config, live, judge phase1.Model) (Batch, error) {
	var b Batch
	if err := c.init(); err != nil {
		return b, err
	}
	model := phase2.ModelName
	if live != nil {
		model = live.ModelName()
	}
	docs := knowledge.DefaultDocuments()
	idx, err := knowledge.New(ctx, docs, nil)
	if err != nil {
		return b, err
	}
	override := c.SystemPrompt
	c.SystemPrompt = ""
	promptID := fingerprint([]string{phase1.Prompt(), phase2.Version})
	if override != "" {
		promptID = fingerprint([]string{"custom-system-v1", override, phase2.Version})
	}
	b = Batch{Created: time.Now().UTC(), Meta: Meta{Config: c, Model: model, Live: live != nil, Prompt: promptID, Corpus: fingerprint(docs), Rubric: Rubric, Dataset: DatasetVersion}}
	if judge != nil {
		b.Meta.Judge = judge.ModelName()
	}
	for _, sample := range Cases() {
		in := sample.Input
		if (c.Split != "all" && c.Split != in.Split) || (c.Only != "" && c.Only != in.Key) {
			continue
		}
		for _, v := range c.Variant {
			if err := ctx.Err(); err != nil {
				return Batch{}, err
			}
			t := time.Now()
			attempt, stop := context.WithTimeout(ctx, 60*time.Second)
			x := run(attempt, in, string(v), c.Revision, override, live, phase3.Retriever{Index: idx})
			stop()
			x.LatencyMS = float64(time.Since(t).Microseconds()) / 1000
			score(&x, sample.Gold, b.Meta)
			if judge != nil && x.Report != nil {
				x.Judgment = assess(ctx, judge, x)
			}
			b.Results = append(b.Results, x)
		}
	}
	if len(b.Results) == 0 {
		return b, ErrInvalid
	}
	b.Aggregate()
	return b, nil
}

// 修复版按用户问题纠正检索主题。判断依据来自题面，评测标注不参与路由。
type repairedReplay struct{ phase2.Replay }

func (p repairedReplay) Complete(ctx context.Context, req phase1.Request) (phase1.Reply, error) {
	reply, err := p.Replay.Complete(ctx, req)
	if err != nil || len(req.Messages) < 2 {
		return reply, err
	}
	question := req.Messages[1].Content
	if strings.Contains(question, "429") || strings.Contains(question, "限流") {
		for j, call := range reply.Message.ToolCalls {
			if call.Function.Name == "search_knowledge" {
				reply.Message.ToolCalls[j].Function.Arguments = `{"topic":"rate_limit","document_type":"runbook","top_k":2}`
			}
		}
	}
	return reply, nil
}

// B/C 与工作台共用 Next 和 Action.Execute。只有日志与链路数据源替换为逐题快照。
func run(ctx context.Context, in Input, v, rev, systemPrompt string, model phase1.Model, retriever phase3.Retriever) Result {
	x := Result{Key: in.Key, Split: in.Split, Question: in.Question, Variant: v, Issues: []string{}}
	if v == "A" {
		applyRules(&x, in.fixture(), rev)
		return x
	}
	mode := "off"
	if v == "C" {
		mode = "direct"
	}
	if model == nil {
		scenario := ""
		if rev == "fixed" && strings.Contains(in.Question, "连接池") {
			scenario = "conflict"
		}
		model = phase2.Replay{}
		if rev == "fixed" {
			model = repairedReplay{phase2.Replay{Scenario: scenario}}
		}
	}
	r := phase2.Run{Input: phase2.Input{Question: in.Question, Mode: mode}, ID: "eval", Model: model.ModelName(), Version: phase2.Version, Epoch: 1}
	for {
		if ctx.Err() != nil {
			x.Error = "DEADLINE"
			break
		}
		// 在构造消息和计量上下文之前替换系统提示。空值沿用 B/C 各自的默认提示。
		action, err := phase2.NextWith(r, phase2.Policy{Prompt: systemPrompt})
		if err != nil {
			x.Error = "INVALID_OUTPUT"
			if errors.Is(err, phase2.ErrBudget) {
				x.Error = "BUDGET"
			}
			break
		}
		if action.Final != nil {
			x.Report = action.Final
			break
		}
		s := action.Step(r)
		s.Started = time.Now().UTC()
		if action.Kind == "tool" {
			s.Result = raw(phase1.Execute(in.fixture(), action.Call, action.Allowed))
		} else {
			s.Result, err = action.Execute(ctx, r, model, retriever)
			// 单独按同一检索词和过滤条件探测五条。探测结果只给评分器，不增加 Agent 上下文。
			if action.Kind == "retrieval" && err == nil && x.Top5 == nil {
				var args map[string]any
				if json.Unmarshal([]byte(action.Call.Function.Arguments), &args) == nil && args != nil {
					args["top_k"] = 5
					probe, e := retriever.Lookup(ctx, r.Mode, phase3.Query(r.Question, action.Observed), raw(args), 0)
					if e == nil {
						for _, h := range probe.Hits {
							x.Top5 = append(x.Top5, fmt.Sprintf("%s@v%d", h.Source, h.Version))
						}
					}
				}
			}
		}
		end := time.Now().UTC()
		s.Finished = &end
		s.Status = "succeeded"
		if err != nil {
			s.Status = "failed"
			x.Error = "CALL_FAILED"
		}
		r.Steps = append(r.Steps, s)
		if action.Kind == "model" {
			var rep phase1.Reply
			_ = json.Unmarshal(s.Result, &rep)
			x.ModelCalls++
			if rep.Usage != nil {
				x.InputTokens += rep.Usage.PromptTokens
				x.OutputTokens += rep.Usage.CompletionTokens
			} else {
				x.UnknownUsage++
			}
		} else {
			var tr phase1.ToolResult
			_ = json.Unmarshal(s.Result, &tr)
			x.Evidence = append(x.Evidence, tr.Items...)
		}
		if err != nil {
			break
		}
	}
	x.Steps = r.Steps
	return x
}

// A 的旧版只凭日志归因，修复版要求同一请求的失败跨度。两条路径会实际重新查询快照。
func applyRules(x *Result, f phase1.Fixture, rev string) {
	call := func(name, args string) phase1.ToolResult {
		id := fmt.Sprintf("rule-%d", len(x.Steps)+1)
		c := phase1.ToolCall{ID: id, Type: "function", Function: phase1.Function{Name: name, Arguments: args}}
		allowed := map[string]bool{}
		for _, e := range x.Evidence {
			if strings.HasPrefix(e.ID, "L") {
				allowed[e.TraceID] = true
			}
		}
		result := phase1.Execute(f, c, allowed)
		x.Steps = append(x.Steps, phase2.Step{Number: len(x.Steps) + 1, Kind: "tool", Name: name, Status: "succeeded", CallID: id, Input: raw(c), Result: raw(result)})
		x.Evidence = append(x.Evidence, result.Items...)
		return result
	}
	r := &phase1.Report{Status: "insufficient", Summary: "缺少同一请求的超时日志和失败跨度。", NextCheck: "检查调用链采样与请求号。", Refs: []string{}, Alternatives: []string{}}
	x.Report = r
	logs := call("search_logs", `{"signal":"upstream_timeout","scope":"service","limit":5}`)
	if len(logs.Items) == 0 {
		return
	}
	l := logs.Items[0]
	r.Refs = append(r.Refs, l.ID)
	if rev == "legacy" {
		r.Status = "hypothesis"
		r.Summary = "入口超时，判断下游首字节超时。"
		return
	}
	trace := call("get_trace", string(raw(map[string]string{"trace_id": l.TraceID, "view": "critical_path"})))
	for _, item := range trace.Items {
		if item.TraceID == l.TraceID && slices.Contains(strings.Fields(item.Text), "status=DEADLINE_EXCEEDED") {
			r.Refs = append(r.Refs, item.ID)
			r.Status = "hypothesis"
			r.Summary = "同一请求的日志与链路显示下游首字节超时。"
			r.NextCheck = "核查调用预算与下游延迟。"
			return
		}
	}
}
