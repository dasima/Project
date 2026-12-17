package benchmark

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"

	"tracepilot/phase1"
	"tracepilot/phase2"
)

type capturePrompt struct{ requests []phase1.Request }

func (*capturePrompt) ModelName() string { return "capture-only" }
func (m *capturePrompt) Complete(ctx context.Context, r phase1.Request) (phase1.Reply, error) {
	m.requests = append(m.requests, r)
	return (phase2.Replay{}).Complete(ctx, r)
}

func TestPromptOverrideAndComparison(t *testing.T) {
	sample := Cases()[0]
	cfg := Config{Variant: "ABC", Only: sample.Input.Key}
	old, err := Execute(t.Context(), cfg, &capturePrompt{}, nil)
	if err != nil || old.Meta.Prompt != fingerprint([]string{phase1.Prompt(), phase2.Version}) {
		t.Fatal("默认批次指纹发生变化", err)
	}
	const custom = "提示词回归测试-v2-95aea1。只读核查，最终以规定的 JSON 格式交付。"
	cfg.SystemPrompt = custom
	spy := &capturePrompt{}
	now, err := Execute(t.Context(), cfg, spy, nil)
	if err != nil {
		t.Fatal(err)
	}
	if now.Meta.Prompt == old.Meta.Prompt || now.Meta.Config.SystemPrompt != "" || bytes.Contains(raw(now), []byte(custom)) {
		t.Fatal("提示词没有更新指纹或原文混入报告")
	}
	var baseline Batch
	if err = json.Unmarshal(raw(old), &baseline); err != nil {
		t.Fatal(err)
	}
	if delta, err := Compare(baseline, now); err != nil || len(delta) != 3 {
		t.Fatal("旧批次对照失败", err)
	}
	byMode := map[bool]int{}
	for _, req := range spy.requests {
		rag := bytes.Contains(req.Tools, []byte("search_knowledge"))
		byMode[rag]++
		if len(req.Messages) < 2 || req.Messages[0].Role != "system" || req.Messages[0].Content != custom || req.Messages[1].Content != sample.Input.Question {
			t.Fatal("B/C 没有在每一轮使用指定提示和题面")
		}
		encoded := raw(req)
		if bytes.Contains(encoded, raw(sample.Gold)) || bytes.Contains(encoded, []byte(`"expected":`)) || bytes.Contains(encoded, []byte(`"relevant":`)) {
			t.Fatal("模型看到了参考标注")
		}
	}
	if byMode[true] < 2 || byMode[false] < 2 || now.Results[0].ModelCalls != 0 {
		t.Fatal("B/C 应有多轮，A 不调用模型", byMode)
	}
	for _, bad := range []string{"  ", string([]byte{0xff}), "hello\x00", strings.Repeat("a", MaxPromptBytes+1)} {
		cfg.SystemPrompt = bad
		if _, err := Execute(t.Context(), cfg, nil, nil); err == nil {
			t.Fatal("非法系统提示未拦截")
		}
	}
}
