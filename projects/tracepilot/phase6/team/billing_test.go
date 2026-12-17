package team

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"tracepilot/phase1"
	"tracepilot/phase2"
	"tracepilot/phase5/connectors"
	"tracepilot/phase5/model"
)

// 在真实持久化 Worker 里使用可计量的本地适配器。第二轮故意省略 usage。
type meteredReplay struct{ calls int }

func (*meteredReplay) ModelName() string { return "fake-metered" }
func (m *meteredReplay) Complete(ctx context.Context, req phase1.Request) (phase1.Reply, error) {
	m.calls++
	r, err := (model.Replay{Case: "timeout"}).Complete(ctx, req)
	if m.calls != 2 {
		r.Usage = &phase1.Usage{PromptTokens: 100, CompletionTokens: 20, TotalTokens: 120}
	}
	return r, err
}
func TestTeamModelCostAndServiceScope(t *testing.T) {
	a, pw := isolatedTeam(t)
	a.Demo = false
	a.Engine.Live = &meteredReplay{}
	a.Engine.Mon = connectors.Config{} // 连接检查必须在本地失败，不访问任何监控服务。
	a.Engine.Pricing = phase2.Pricing{Input: 2, Output: 5, Currency: "CNY"}
	guest := teamBrowser{h: a.Handler(localTeamHost)}
	guest.call(t, "POST", "/v1/demo", "", teamJSON{"name": "admin"}, 403)
	user := guest.login(t, "admin", pw["admin"])
	in := snapshotInput("timeout")
	in["live"] = true
	in["question"] = "网关超时 password=hidden api_key=sample"
	var res struct {
		ID string `json:"run_id"`
	}
	if json.Unmarshal(user.call(t, "POST", "/v1/runs", "cost", in, 202).Body.Bytes(), &res) != nil || res.ID == "" {
		t.Fatal("提交失败")
	}
	run := user.process(t, a, res.ID)
	if strings.Contains(run.Question, "hidden") || strings.Contains(run.Question, "sample") {
		t.Fatal("敏感问题原文被保存")
	}
	n, unknown := 0, 0
	for _, x := range run.Steps {
		if x.Kind != "model" {
			continue
		}
		n++
		if x.Cost == nil {
			unknown++
			continue
		}
		if *x.Cost != 0.0003 || x.Currency == nil || *x.Currency != "CNY" {
			t.Fatal("模型步骤计费有误")
		}
	}
	if n != 4 || unknown != 1 {
		t.Fatal(n, unknown)
	}
	var stats struct {
		Known                                  *float64 `json:"known_cny"`
		USD                                    *float64 `json:"known_usd"`
		Unpriced, Unknown, Tokens, Runs, Users int
	}
	if json.Unmarshal(user.call(t, "GET", "/v1/stats", "", nil).Body.Bytes(), &stats) != nil || stats.Known == nil || *stats.Known != 0.0009 || stats.USD != nil || stats.Unpriced != 1 || stats.Unknown != 1 || stats.Tokens != 360 || stats.Users != 1 || stats.Runs != 1 {
		t.Fatalf("聚合统计不符 %+v", stats)
	}
	if json.Unmarshal(user.call(t, "GET", "/v1/stats?service=billing", "", nil).Body.Bytes(), &stats) != nil || stats.Known != nil || stats.Runs != 0 || stats.Users != 0 {
		t.Fatal("跨服务汇总泄露")
	}
	user.call(t, "GET", "/v1/eval/", "", nil, 200)
	batch := user.call(t, "POST", "/v1/eval/batches", "", teamJSON{"split": "dev", "variant": "A", "only": "INC-02-1"}, 201)
	var b struct{ ID string }
	if json.Unmarshal(batch.Body.Bytes(), &b) != nil || b.ID == "" {
		t.Fatal("未生成评测编号")
	}
	user.call(t, "GET", "/v1/eval/batches/"+b.ID+"?service=billing", "", nil, 404)
	user.call(t, "GET", "/v1/eval/batches/"+b.ID+"?download=1&service=gateway", "", nil, 200)
}
func TestRateValidation(t *testing.T) {
	t.Setenv("TP_INPUT_PRICE", "NaN")
	t.Setenv("TP_OUTPUT_PRICE", "2")
	t.Setenv("TP_CURRENCY", "CNY")
	if _, err := pricing(); err == nil {
		t.Fatal("费率异常")
	}
	t.Setenv("TP_INPUT_PRICE", "1.25")
	if p, err := pricing(); err != nil || p.Input != 1.25 {
		t.Fatal(p, err)
	}
}
