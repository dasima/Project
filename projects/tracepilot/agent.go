package main

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

type Evidence struct {
	ID     string `json:"id"`
	Source string `json:"source"`
	Text   string `json:"text"`
}
type Turn struct {
	Question  string     `json:"question"`
	Available []string   `json:"available"`
	Observed  []Evidence `json:"observed"`
}
type Decision struct {
	Tool         string   `json:"tool"`
	Summary      string   `json:"summary"`
	NextCheck    string   `json:"next_check"`
	Refs         []string `json:"refs"`
	Insufficient bool     `json:"insufficient"`
	Tokens       int      `json:"-"`
}
type Planner interface {
	Next(context.Context, Turn) (Decision, error)
}
type Incident struct {
	Question string `json:"question"`
	Logs     string `json:"logs"`
	Metrics  string `json:"metrics"`
	Changes  string `json:"changes"`
	Traces   string `json:"traces"`
}
type Example struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Incident
}
type Step struct {
	Tool      string `json:"tool"`
	ElapsedMS int64  `json:"elapsed_ms"`
	Count     int    `json:"count"`
}
type Report struct {
	ID           string     `json:"id"`
	Mode         string     `json:"mode"`
	Summary      string     `json:"summary"`
	NextCheck    string     `json:"next_check"`
	Refs         []string   `json:"refs"`
	Insufficient bool       `json:"insufficient"`
	Evidence     []Evidence `json:"evidence"`
	Steps        []Step     `json:"steps"`
	ElapsedMS    int64      `json:"elapsed_ms"`
	Tokens       int        `json:"tokens"`
}

var sources = []string{"logs", "metrics", "traces", "changes"}

func (i Incident) source(tool string) string {
	switch tool {
	case "logs":
		return i.Logs
	case "metrics":
		return i.Metrics
	case "changes":
		return i.Changes
	case "traces":
		return i.Traces
	}
	return ""
}
func (i Incident) validate() error {
	if strings.TrimSpace(i.Question) == "" || len(i.Question) > 3000 {
		return errors.New("请填写故障描述，最多 3000 字节")
	}
	total := 0
	for _, src := range sources {
		raw := strings.TrimSpace(i.source(src))
		if len(raw) > 12000 || strings.Count(raw, "\n") >= 60 {
			return errors.New("每类证据最多 60 行、12000 字节，请选取相关时间段")
		}
		total += len(raw)
	}
	if total == 0 {
		return errors.New("请至少提供一条脱敏证据")
	}
	return nil
}
func readSnapshot(inc Incident, src string) []Evidence {
	var result []Evidence
	for _, line := range strings.Split(inc.source(src), "\n") {
		line = strings.TrimSpace(line)
		if line != "" {
			result = append(result, Evidence{fmt.Sprintf("%s%d", strings.ToUpper(src[:1]), len(result)+1), src, line})
		}
	}
	return result
}

// No model-supplied path, query or command is executable. Each snapshot can be read once.
func investigate(ctx context.Context, p Planner, i Incident) (Report, error) {
	start := time.Now()
	r := Report{Evidence: []Evidence{}, Steps: []Step{}, Refs: []string{}}
	if err := i.validate(); err != nil {
		return r, err
	}
	t := Turn{Question: i.Question, Observed: []Evidence{}, Available: []string{}}
	for _, s := range sources {
		if strings.TrimSpace(i.source(s)) != "" {
			t.Available = append(t.Available, s)
		}
	}
	for n := 0; n <= len(sources); n++ {
		if err := ctx.Err(); err != nil {
			return r, err
		}
		before := time.Now()
		d, err := p.Next(ctx, t)
		if err != nil {
			return r, err
		}
		if err := ctx.Err(); err != nil {
			return r, err
		}
		r.Tokens += d.Tokens
		if d.Tool == "finish" {
			if len(t.Observed) == 0 || strings.TrimSpace(d.Summary) == "" || strings.TrimSpace(d.NextCheck) == "" {
				return r, errors.New("缺少证据、结论或下一步检查")
			}
			seen := map[string]bool{}
			used := map[string]bool{}
			for _, id := range d.Refs {
				pos := slices.IndexFunc(t.Observed, func(e Evidence) bool { return e.ID == id })
				if pos < 0 || seen[id] {
					return r, errors.New("结论引用了未读取或重复的证据")
				}
				seen[id] = true
				used[t.Observed[pos].Source] = true
			}
			if !d.Insufficient && len(used) < 2 {
				return r, errors.New("明确假设须引用至少两类已读证据，请补充资料后再试")
			}
			r.Summary, r.NextCheck, r.Insufficient = d.Summary, d.NextCheck, d.Insufficient
			r.Refs = append(r.Refs, d.Refs...)
			r.Evidence = t.Observed
			r.Steps = append(r.Steps, Step{"finish", time.Since(before).Milliseconds(), len(d.Refs)})
			r.ElapsedMS = time.Since(start).Milliseconds()
			return r, nil
		}
		pos := slices.Index(t.Available, d.Tool)
		if pos < 0 {
			return r, errors.New("决策器请求了未知、缺失或已读取的工具")
		}
		batch := readSnapshot(i, d.Tool)
		t.Observed = append(t.Observed, batch...)
		t.Available = slices.Delete(t.Available, pos, pos+1)
		r.Steps = append(r.Steps, Step{d.Tool, time.Since(before).Milliseconds(), len(batch)})
	}
	return r, errors.New("超出工具调用预算")
}

type baseline struct{}
type pair struct{ source, marker, other, corroboration, summary, next string }

var patterns = []pair{
	{"logs", "pool_wait_timeout", "metrics", "db_in_use=db_max", "数据库连接池已满，请求在等待连接时超时。仍需区分慢查询和连接未释放。", "按实例对齐连接等待时长、活跃事务和慢查询，检查连接归还路径。"},
	{"logs", "upstream_status=429", "traces", "http.status_code=429", "上游返回了 429，优先排查上游限流。具体限额类型尚未确定。", "按供应商和模型分组核对配额、并发与 Retry-After，检查重试是否放大流量。"},
	{"logs", "upstream_timeout", "traces", "status=DEADLINE_EXCEEDED", "下游调用超过截止时间。当前证据不足以区分下游变慢和超时预算过短。", "按同一请求对齐调用耗时和剩余超时预算，比较发布前后的下游 P95 与错误率。"},
}

func fieldValue(line, key string) string {
	for _, f := range strings.Fields(line) {
		if v, ok := strings.CutPrefix(f, key+"="); ok {
			return strings.Trim(v, ",，")
		}
	}
	return ""
}
func matchesLine(e Evidence, src, marker string) bool {
	return e.Source == src && fieldValue(e.Text, "source") != "user_input" && slices.Contains(strings.Fields(e.Text), marker)
}
func correlates(a, b Evidence) bool {
	key := "trace"
	if b.Source == "metrics" {
		key = "pool"
	}
	id := fieldValue(a.Text, key)
	if id == "" || id != fieldValue(b.Text, key) {
		return false
	}
	for _, f := range []string{"pod", "worker", "provider", "service"} {
		av, bv := fieldValue(a.Text, f), fieldValue(b.Text, f)
		if av != "" && bv != "" && av != bv {
			return false
		}
	}
	return true
}
func (baseline) Next(_ context.Context, t Turn) (Decision, error) {
	// This deterministic comparator is intentionally narrow. It never sees the expected labels.
	if slices.Contains(t.Available, "logs") {
		return Decision{Tool: "logs"}, nil
	}
	var hits []Decision
	var refs []string
	for _, v := range patterns {
	nextPair:
		for _, a := range t.Observed {
			if !matchesLine(a, v.source, v.marker) {
				continue
			}
			if !slices.Contains(refs, a.ID) {
				refs = append(refs, a.ID)
			}
			if slices.Contains(t.Available, v.other) {
				return Decision{Tool: v.other}, nil
			}
			for _, b := range t.Observed {
				if matchesLine(b, v.other, v.corroboration) && correlates(a, b) {
					hits = append(hits, Decision{Tool: "finish", Summary: v.summary, NextCheck: v.next, Refs: []string{a.ID, b.ID}})
					break nextPair
				}
			}
		}
	}
	if len(hits) == 1 {
		return hits[0], nil
	}
	if len(t.Available) > 0 {
		return Decision{Tool: t.Available[0]}, nil
	}
	missing := "本地规则未匹配到同一请求或连接池的两类异常证据，暂时无法归因。"
	if find := slices.ContainsFunc(t.Observed, func(e Evidence) bool { return e.Source == "changes" }); find {
		missing += " 仅凭发布时间接近，无法判断是新版本导致了故障。"
	}
	if len(hits) > 1 {
		missing = "同时出现多组异常，无法判断哪一种主导了本次故障。"
	}
	if len(refs) == 0 && len(t.Observed) > 0 {
		refs = append(refs, t.Observed[0].ID)
	}
	return Decision{Tool: "finish", Summary: missing, NextCheck: "补充同一服务、时间窗口和请求 ID 的错误日志、调用链及相应指标，核对首个异常点。", Insufficient: true, Refs: slices.Compact(refs)}, nil
}
