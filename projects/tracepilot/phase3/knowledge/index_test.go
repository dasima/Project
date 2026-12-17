package knowledge

import (
	"context"
	"errors"
	"math"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

func makeIndex(t *testing.T, docs []Document, emb Embedder) *Index {
	t.Helper()
	idx, err := New(t.Context(), docs, emb)
	if err != nil {
		t.Fatal(err)
	}
	return idx
}
func gatewayQuery() Query {
	return Query{Workspace: "demo", Service: "gateway", Text: "gw81 网关 504 等待首字节超时 upstream_timeout first_byte=false", DocumentType: "all", TopK: 5}
}
func lookup(t *testing.T, idx *Index, q Query) []Hit {
	t.Helper()
	hits, err := idx.Search(t.Context(), q)
	if err != nil {
		t.Fatal(err)
	}
	return hits
}

func TestHybridRetrieval(t *testing.T) {
	idx := makeIndex(t, DefaultDocuments(), nil)
	q := gatewayQuery()
	hits := lookup(t, idx, q)
	for _, h := range hits {
		t.Logf("%s v%d #%d · 关键词 #%d (%.4f) · 余弦 #%d (%.4f) · RRF %.5f", h.Source, h.Version, h.Ordinal, h.KeywordRank, h.KeywordScore, h.VectorRank, h.VectorScore, h.Score)
	}
	if len(hits) < 2 || hits[0].Source != "gw-first-byte" || hits[0].Version != 2 || hits[0].Ordinal != 0 || hits[0].Heading != "首字节等待超时" || !strings.Contains(hits[0].Text, "P99") || hits[0].KeywordRank != 1 || hits[0].VectorRank != 1 || math.Abs(hits[0].Score-2.0/61) > 1e-12 {
		t.Fatalf("首位手册或排名不符 %+v", hits)
	}
	for _, h := range hits {
		if h.Source != "gw-first-byte" && h.Source != "pool-history" {
			t.Fatalf("越界或过期文档 %+v", h)
		}
	}
	if !reflect.DeepEqual(hits, lookup(t, idx, q)) {
		t.Fatal("重放顺序不稳定")
	}
	q.TopK = 1
	if !reflect.DeepEqual(hits[:1], lookup(t, idx, q)) {
		t.Fatal("top_k 未生效")
	}
	q.DocumentType = "postmortem"
	q.Topic = "connection_pool"
	if got := lookup(t, idx, q); len(got) != 1 || got[0].Source != "pool-history" {
		t.Fatalf("找不到反例 %+v", got)
	}
	q.Topic = "latency"
	if got := lookup(t, idx, q); len(got) != 0 {
		t.Fatal("跨类型召回", got)
	}
	q = gatewayQuery()
	q.Text = "xylophonetest"
	if got := lookup(t, idx, q); len(got) != 0 {
		t.Fatal("哈希碰撞被当作命中")
	}
}

func TestScopeAndExpiry(t *testing.T) {
	d := DefaultDocuments()[0]
	q := gatewayQuery()
	other := d
	other.Workspace = "outside"
	other.Body = "另一租户 网关首字节超时"
	if a, b := lookup(t, makeIndex(t, []Document{d}, nil), q), lookup(t, makeIndex(t, []Document{d, other}, nil), q); !reflect.DeepEqual(a, b) {
		t.Fatal("其他租户影响排名")
	}
	q.Service = "different"
	if got := lookup(t, makeIndex(t, []Document{d, other}, nil), q); len(got) != 0 {
		t.Fatal("越权读取")
	}
	q = gatewayQuery()
	next := d
	next.Version++
	next.ExpiresAt = time.Now().Add(time.Hour)
	next.Body = "新版本。首字节超时 504"
	idx := makeIndex(t, []Document{next, d}, nil)
	q.At = next.ExpiresAt.Add(-time.Nanosecond)
	if got := lookup(t, idx, q); len(got) != 1 || got[0].Version != 3 {
		t.Fatalf("新旧并存 %+v", got)
	}
	q.At = next.ExpiresAt
	if got := lookup(t, idx, q); len(got) != 0 {
		t.Fatalf("到期后恢复了旧手册 %+v", got)
	}
	if err := idx.Publish(t.Context(), d); err == nil {
		t.Fatal("回滚到旧版本")
	}
	next.Version++
	next.Status = "draft"
	if err := idx.Publish(t.Context(), next); err == nil {
		t.Fatal("发布草稿")
	}
}

func TestChunkOverlap(t *testing.T) {
	body := strings.Repeat("上", 340) + strings.Repeat("中", 60) + strings.Repeat("下", 100)
	parts := sections("# 标题一\n" + body + "\n## 标题二\n新节")
	if len(parts) != 3 || parts[0].heading != "标题一" || parts[1].heading != "标题一" || parts[2].heading != "标题二" || parts[2].text != "新节" {
		t.Fatal("标题分段错误", parts)
	}
	if utf8.RuneCountInString(parts[0].text) != 400 || utf8.RuneCountInString(parts[1].text) != 160 || !strings.HasPrefix(parts[1].text, strings.Repeat("中", 60)) {
		t.Fatal("重叠错误")
	}
	if !slices.Equal(tokenize("首字节 UPSTREAM_TIMEOUT 504"), []string{"首字", "字节", "upstream_timeout", "504"}) {
		t.Fatal("分词错误")
	}
}

func TestPublishConcurrent(t *testing.T) {
	idx := makeIndex(t, DefaultDocuments(), nil)
	q := gatewayQuery()
	q.Topic = "latency"
	d := DefaultDocuments()[0]
	var wg sync.WaitGroup
	for version := 3; version < 12; version++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			next := d
			next.Version = version
			// 后来的版本先提交时，旧版本应该收到冲突错误。
			_ = idx.Publish(t.Context(), next)
			hits, err := idx.Search(t.Context(), q)
			if err != nil || len(hits) != 2 || hits[0].Version != hits[1].Version || hits[0].Version < version {
				t.Errorf("看到了部分提交 %+v %v", hits, err)
			}
		}()
	}
	wg.Wait()
	if got := lookup(t, idx, q); len(got) == 0 || got[0].Version != 11 {
		t.Fatal("并发发布未保留最高版本")
	}
}

func TestManifestAndQueryBounds(t *testing.T) {
	for _, s := range []string{"null", "[] []", `[{"title":"only"}]`, `[{"unknown":123}]`, strings.Repeat("x", maxBytes+1)} {
		if _, err := ReadDocuments(strings.NewReader(s)); err == nil {
			t.Errorf("清单未拦截 长度 %d", len(s))
		}
	}
	docs := DefaultDocuments()
	if _, err := New(t.Context(), append(docs, docs[0]), nil); err == nil {
		t.Fatal("来源版本号重复")
	}
	idx := makeIndex(t, docs, nil)
	for _, edit := range []func(*Query){func(q *Query) { q.TopK = 0 }, func(q *Query) { q.TopK = 6 }, func(q *Query) { q.Workspace = "" }, func(q *Query) { q.DocumentType = "root" }, func(q *Query) { q.Topic = "custom" }, func(q *Query) { q.Text = "" }} {
		q := gatewayQuery()
		edit(&q)
		if _, err := idx.Search(t.Context(), q); err == nil {
			t.Fatalf("查询未校验 %+v", q)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := idx.Search(ctx, gatewayQuery()); !errors.Is(err, context.Canceled) {
		t.Fatal("未响应取消")
	}
}
