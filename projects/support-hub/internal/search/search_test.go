package search

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
)

func seed(t *testing.T) []Doc {
	t.Helper()
	b, err := os.ReadFile("../../knowledge.json")
	if err != nil {
		t.Fatal(err)
	}
	var docs []Doc
	if err = json.Unmarshal(b, &docs); err != nil {
		t.Fatal(err)
	}
	return docs
}

func localEngine(t *testing.T) *Engine {
	t.Helper()
	t.Setenv("SUPPORT_SEARCH", "")
	return New()
}
func ids(r Result) []string {
	out := []string{}
	for _, h := range r.Hits {
		out = append(out, h.ID)
	}
	return out
}
func checkHits(t *testing.T, r Result, n int) {
	t.Helper()
	if len(r.Hits) != n {
		t.Fatal("unexpected count", r)
	}
	seen := map[string]bool{}
	last := 1.0
	for _, h := range r.Hits {
		if seen[h.ID] || h.Score > last || h.Score < 0 {
			t.Fatal("invalid score/duplicate candidate", r)
		}
		seen[h.ID] = true
		last = h.Score
	}
}

func TestPublishedForms(t *testing.T) {
	docs, e := seed(t), localEngine(t)
	count := 0
	for _, d := range docs {
		for _, form := range append([]string{d.Question}, d.Variants...) {
			r := e.Rank(context.Background(), "  "+form+"？！ ", docs)
			checkHits(t, r, 3)
			if r.Method != "exact" || r.Hits[0].ID != d.ID || r.Ambiguous {
				t.Fatalf("%s %s %+v", d.ID, form, r)
			}
			count++
		}
	}
	t.Log("exact", count)
}
func TestAmbiguity(t *testing.T) {
	docs, e := seed(t), localEngine(t)
	for _, q := range []string{"记录没了", "历史不见了", "天气如何", "人工客服", "钱扣了，为什么还看不了高清？"} {
		r := e.Rank(context.Background(), q, docs)
		t.Log(q, r)
		checkHits(t, r, 3)
		if !r.Ambiguous {
			t.Fatal(q, "should prompt for clarification")
		}
		if q == "记录没了" && (!slices.Contains(ids(r), "DL-01") || !slices.Contains(ids(r), "PLAY-01")) {
			t.Fatal(r)
		}
	}
	d := Doc{ID: "NEW-01", Question: "如何设置支付口令？", Variants: []string{"设置交易口令"}}
	r := e.Rank(context.Background(), "设 置交 易 口令！？", []Doc{d, d})
	checkHits(t, r, 1)
	if r.Method != "exact" || r.Hits[0].ID != "NEW-01" {
		t.Fatal(r)
	}
	checkHits(t, e.Rank(context.Background(), "", nil), 0)
}

func TestOfflineEvaluation(t *testing.T) {
	docs, e := seed(t), localEngine(t)
	b, err := os.ReadFile("evaluation.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases [][2]string
	if err = json.Unmarshal(b, &cases); err != nil {
		t.Fatal(err)
	}
	exact, one, three, unsure := 0, 0, 0, 0
	for _, tc := range cases {
		q, id := tc[0], tc[1]
		r := e.Rank(context.Background(), q, docs)
		checkHits(t, r, 3)
		if r.Method == "exact" {
			exact++
		}
		if id == r.Hits[0].ID {
			one++
		} else {
			t.Logf("want %s for %s, got %v", id, q, r)
		}
		if slices.Contains(ids(r), id) {
			three++
		}
		if r.Ambiguous {
			unsure++
		}
	}
	t.Logf("%d synthetic queries, exact=%d, first=%d, top3=%d, clarify=%d", len(cases), exact, one, three, unsure)
	if exact > 0 || three*100 < len(cases)*85 {
		t.Error("check evaluation data and ranking regression")
	}
}

type mockTransport func(*http.Request) (*http.Response, error)

func (f mockTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func mockJSON(x any) *http.Response {
	b, _ := json.Marshal(x)
	return &http.Response{Body: io.NopCloser(strings.NewReader(string(b))), StatusCode: 200}
}
func provider(t *testing.T) *Engine {
	t.Setenv("BAILIAN_WORKSPACE_ID", "test")
	t.Setenv("DASHSCOPE_API_KEY", "mock")
	t.Setenv("SUPPORT_SEARCH", "bailian")
	t.Setenv("SUPPORT_RERANK_MODEL", "qwen-plus")
	return New()
}

func TestProvider(t *testing.T) {
	docs, e := seed(t), provider(t)
	sent, reranks := 0, 0
	e.client.Transport = mockTransport(func(req *http.Request) (*http.Response, error) {
		if req.Header.Get("Authorization") != "Bearer mock" {
			t.Fatal("missing auth")
		}
		if strings.HasSuffix(req.URL.Path, "/chat/completions") {
			reranks++
			return mockJSON(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": `{"ids":["FAKE"]}`}}}}), nil
		}
		var body struct{ Input []string }
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil || len(body.Input) > 10 {
			t.Fatal(err)
		}
		rows := []any{}
		sent += len(body.Input)
		for i := len(body.Input) - 1; i >= 0; i-- {
			rows = append(rows, map[string]any{"index": i, "embedding": []float64{1, 0}})
		}
		return mockJSON(map[string]any{"data": rows}), nil
	})
	ctx := context.Background()
	for _, s := range []string{"充值没到账怎么办", "请看链接 https://example.com/s/private", "验证码 123456", "私密文件 example.pdf"} {
		r := e.Rank(ctx, s, docs)
		if sent != 0 {
			t.Fatal("exact or sensitive query left machine: ", r)
		}
	}
	r := e.Rank(ctx, "记录没了", docs)
	if sent != 97 || r.Method != "hybrid" || reranks != 1 || slices.Contains(ids(r), "FAKE") {
		t.Fatal("provider/index error", sent, reranks, r)
	}
	docs[0].Question = "怎么查没到账的充值"
	e.Rank(ctx, "新的问题", docs)
	if sent != 99 {
		t.Fatal("must re-embed one edited question and one new user message", sent)
	}
	e.client.Transport = mockTransport(func(_ *http.Request) (*http.Response, error) { return nil, fmt.Errorf("service unavailable") })
	r = e.Rank(ctx, "卡里钱少了，软件余额不变", docs)
	if r.Method != "local-fallback" || !e.coolingDown() {
		t.Fatal(r)
	}
	checkHits(t, r, 3)
}

func TestValidRerankAndUntrustedResponse(t *testing.T) {
	e := provider(t)
	entries := map[string]Doc{"A": {ID: "A", Question: "怎么付款"}, "B": {ID: "B", Question: "怎么退款"}, "C": {ID: "C", Question: "如何续订"}}
	ids := []string{"B", "A", "C"}
	e.client.Transport = mockTransport(func(req *http.Request) (*http.Response, error) {
		var payload struct {
			Model    string
			Messages []struct{ Content string }
		}
		if err := json.NewDecoder(req.Body).Decode(&payload); err != nil || payload.Model != "qwen-plus" || len(payload.Messages) != 2 {
			t.Fatal("incorrect prompt", err)
		}
		content, err := json.Marshal(map[string]any{"ids": ids})
		if err != nil {
			t.Fatal(err)
		}
		return mockJSON(map[string]any{"choices": []any{map[string]any{"message": map[string]any{"content": string(content)}}}}), nil
	})
	h := []Hit{{"A", .50}, {"B", .49}, {"C", .48}}
	if !e.reorder(context.Background(), "我想退订", h, entries) {
		t.Fatal("valid permutation refused")
	}
	sortHits(h)
	if h[0].ID != "B" {
		t.Fatal("reranking ignored")
	}
	before := slices.Clone(h)
	for _, bad := range [][]string{{"A", "A", "C"}, {"X", "B", "C"}, {"B"}} {
		ids = bad
		if e.reorder(context.Background(), "收费咨询", h, entries) || !slices.Equal(before, h) {
			t.Fatal("invalid permutation accepted", bad)
		}
	}
}

func TestNoCloudWithMissingCredentials(t *testing.T) {
	t.Setenv("SUPPORT_SEARCH", "bailian")
	t.Setenv("DASHSCOPE_API_KEY", "")
	t.Setenv("BAILIAN_WORKSPACE_ID", "test")
	e := New()
	r := e.Rank(context.Background(), "刚才那笔钱有问题", seed(t))
	if e.Mode() != "local" || r.Method != "local-fallback" || !r.Ambiguous ||
		!slices.Equal(ids(r), []string{"PAY-01", "PAY-02", "PAY-03"}) {
		t.Fatal(r)
	}
}
