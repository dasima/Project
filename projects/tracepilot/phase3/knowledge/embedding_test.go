package knowledge

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestHTTPEmbedding(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Model    string   `json:"model"`
			Input    []string `json:"input"`
			Encoding string   `json:"encoding_format"`
		}
		body, _ := io.ReadAll(r.Body)
		if json.Unmarshal(body, &request) != nil || r.URL.Path != "/v1/embeddings" || r.Method != "POST" ||
			request.Model != "demo-embed" || request.Encoding != "float" || r.Header.Get("Authorization") != "Bearer mock-secret" || strings.Contains(string(body), "mock-secret") {
			t.Error("向量请求协议错误")
			http.Error(w, "bad", 400)
			return
		}
		if len(request.Input) == 2 {
			// 故意颠倒响应顺序，分别对应路由和首字节分块。
			fmt.Fprint(w, `{"data":[{"index":1,"embedding":[0,5]},{"index":0,"embedding":[3,0]}]}`)
			return
		}
		if len(request.Input) != 1 || request.Input[0] != "TTFB" {
			t.Errorf("意外文本 %v", request.Input)
		}
		fmt.Fprint(w, `{"data":[{"index":0,"embedding":[2,0]}]}`)
	}))
	defer server.Close()
	emb, err := NewHTTPEmbedder(server.URL+"/v1/embeddings", "demo-embed", "mock-secret")
	if err != nil {
		t.Fatal(err)
	}
	idx := makeIndex(t, DefaultDocuments()[:2], emb)
	q := gatewayQuery()
	q.Text = "TTFB"
	hits := lookup(t, idx, q)
	if len(hits) != 1 || hits[0].Ordinal != 0 || hits[0].VectorScore != 1 || hits[0].KeywordRank != 0 || hits[0].Model != "demo-embed" {
		t.Fatalf("仅语义命中或批量顺序不符合预期 %+v", hits)
	}
	q.Service = "denied"
	q.Text = "outside"
	if got := lookup(t, idx, q); len(got) > 0 {
		t.Fatal("越界查询")
	}
}

func TestEmbeddingBoundaries(t *testing.T) {
	for _, url := range []string{"http://remote.invalid/embeddings", "https://example.invalid/chat/completions", "https://example.invalid/embeddings?token=1", "https://u:p@example.invalid/embeddings"} {
		if _, err := NewHTTPEmbedder(url, "demo", ""); err == nil {
			t.Fatalf("未拒绝地址 %s", url)
		}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect/embeddings":
			http.Redirect(w, r, "/elsewhere", 302)
		case "/error/embeddings":
			http.Error(w, "private-content", 500)
		case "/missing/embeddings":
			fmt.Fprint(w, `{"data":[{"index":0,"embedding":[1,2]}]}`)
		case "/duplicate/embeddings":
			fmt.Fprint(w, `{"data":[{"index":0,"embedding":[1,2]},{"index":0,"embedding":[3,4]}]}`)
		default:
			t.Error("重定向泄露了请求")
		}
	}))
	defer server.Close()
	for _, path := range []string{"/redirect/embeddings", "/error/embeddings", "/missing/embeddings", "/duplicate/embeddings"} {
		emb, err := NewHTTPEmbedder(server.URL+path, "demo", "")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := emb.Embed(t.Context(), []string{"one", "two"}); err == nil || strings.Contains(err.Error(), "private-content") {
			t.Fatalf("响应未拒绝或泄露正文 %v", err)
		}
	}
}

// 模拟远端模型改了维度，确保嵌入失败时不破坏旧索引。
type stubVectors struct{ vec []float64 }

func (s *stubVectors) Model() string { return "test-v1" }
func (s *stubVectors) Embed(_ context.Context, texts []string) ([][]float64, error) {
	out := make([][]float64, len(texts))
	for i := range out {
		out[i] = s.vec
	}
	return out, nil
}

func TestPublishFailurePreservesIndex(t *testing.T) {
	docs := DefaultDocuments()[:1]
	emb := &stubVectors{[]float64{1, 2}}
	idx := makeIndex(t, docs, emb)
	want := lookup(t, idx, gatewayQuery())
	bad := docs[0]
	bad.Version++
	for _, v := range [][]float64{nil, {1}, {0, 0}, {0, math.Inf(1)}, {1, math.NaN()}} {
		emb.vec = v
		if err := idx.Publish(t.Context(), bad); err == nil {
			t.Fatal("无效嵌入被发布", v)
		}
	}
	emb.vec = []float64{1, 2}
	if got := lookup(t, idx, gatewayQuery()); !reflect.DeepEqual(want, got) {
		t.Fatal("发布失败后旧版损坏")
	}
}
