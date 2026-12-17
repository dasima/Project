package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"tracepilot/phase1"
	"tracepilot/phase2"
	"tracepilot/phase3"
	"tracepilot/phase3/knowledge"
)

// 模拟服务仅充当模型，协议往返、查日志、查链路和检索均由真实代码执行。
func TestModelAndRetrieval(t *testing.T) {
	n := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n++
		var req phase1.Request
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
			return
		}
		if r.URL.Path != "/v1/chat/completions" || req.ToolChoice != "auto" || !strings.Contains(string(req.Tools), "search_knowledge") || len(req.Messages) != n*2 {
			t.Error("模型请求未按协议重建")
		}
		if n == 4 && !strings.Contains(req.Messages[7].Content, "gw-first-byte@v2#0") {
			t.Error("知识未回到模型输入")
		}
		reply, err := (phase2.Replay{}).Complete(r.Context(), req)
		if err != nil {
			t.Error(err)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"choices": []phase1.Reply{reply}, "usage": phase1.Usage{PromptTokens: 10, CompletionTokens: 2, TotalTokens: 12}})
	}))
	defer srv.Close()
	client, err := phase1.NewClient(srv.URL+"/v1/chat/completions", "mock", "")
	if err != nil {
		t.Fatal(err)
	}
	idx, err := knowledge.New(t.Context(), knowledge.DefaultDocuments(), nil)
	if err != nil {
		t.Fatal(err)
	}
	ret := phase3.Retriever{Index: idx}
	r, err := phase2.Local(t.Context(), phase2.Input{Case: "serial", Mode: "direct"}, client, ret)
	if err != nil || len(r.Steps) != 7 || n != 4 || !slices.Equal(r.Report.Refs, []string{"L1", "T2", "K1"}) {
		t.Fatalf("模型与检索联调失败 %v", err)
	}
	for _, step := range r.Steps {
		if step.Started.IsZero() || step.Finished == nil || step.Finished.Before(step.Started) {
			t.Error("单步时间无效")
		}
	}
}
func TestCompare(t *testing.T) {
	idx, err := knowledge.New(t.Context(), knowledge.DefaultDocuments(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, raw := range []bool{false, true} {
		if err := compare(t.Context(), "direct", "serial", phase2.Replay{}, phase3.Retriever{Index: idx}, raw); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := compare(ctx, "off", "serial", phase2.Replay{}, phase3.Retriever{}, false); err == nil {
		t.Fatal("已取消")
	}
}
