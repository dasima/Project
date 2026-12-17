package knowledge

import (
	"context"
	"errors"
	"math"
	"slices"
	"strings"
)

// EmbeddedChunk 在进程内索引与持久化存储之间传递已归一化的向量。
// 数据库已经计算余弦时，Vector 置空，把分数写到 Hit.VectorScore。
type EmbeddedChunk struct {
	Hit    Hit
	Vector []float64
}

// EmbedDocument 复用第三阶段的分块、版本校验、批量向量化与异常向量检查。
func EmbedDocument(ctx context.Context, doc Document, model Embedder) ([]EmbeddedChunk, error) {
	if doc.Status != "published" {
		return nil, errors.New("只处理审核发布的文档")
	}
	idx, err := New(ctx, []Document{doc}, model)
	if err != nil {
		return nil, err
	}
	chunks := idx.active[doc.key()].chunks
	if len(chunks) == 0 {
		return nil, errors.New("文档已到期或不存在有效分块")
	}
	out := make([]EmbeddedChunk, len(chunks))
	for i, c := range chunks {
		out[i] = EmbeddedChunk{c.hit, c.vector}
	}
	return out, nil
}

// EmbedQuery 把同一模型的向量交给底层存储做精确检索。
func EmbedQuery(ctx context.Context, q Query, model Embedder, dim int) ([]float64, error) {
	if strings.TrimSpace(q.Text) == "" || len(q.Text) > 16<<10 || q.TopK < 1 || q.TopK > 5 ||
		(q.Topic != "" && !slices.Contains(topics, q.Topic)) || !slices.Contains([]string{"", "all", "runbook", "postmortem"}, q.DocumentType) {
		return nil, errors.New("查询内容、主题、类型或 top_k 不合法")
	}
	if len(tokenize(q.Text)) == 0 {
		return nil, nil
	}
	if model == nil {
		model = HashEmbedder{}
	}
	out, err := encode(ctx, model, []string{q.Text}, dim)
	if err != nil {
		return nil, err
	}
	return out[0], nil
}

// Fuse 复用 BM25 与 RRF。SQL 余弦和本机点积都进入相同的排序器。
// 只允许调用方传入已按工作区、服务、有效期及模型版本过滤的片段。
func Fuse(ctx context.Context, q Query, model Embedder, vector []float64, rows []EmbeddedChunk) ([]Hit, error) {
	if q.TopK < 1 || q.TopK > 5 || len(vector) == 0 {
		return nil, errors.New("查询预算或向量无效")
	}
	if model == nil {
		model = HashEmbedder{}
	}
	chunks := make([]chunk, 0, len(rows))
	seen := make(map[struct {
		source           string
		version, ordinal int
	}]bool)
	for _, row := range rows {
		h := row.Hit
		if h.Model != model.Model() || (row.Vector != nil && len(row.Vector) != len(vector)) || math.IsNaN(h.VectorScore) || math.IsInf(h.VectorScore, 0) {
			return nil, errors.New("分块向量与检索配置不符")
		}
		key := struct {
			source           string
			version, ordinal int
		}{h.Source, h.Version, h.Ordinal}
		if seen[key] {
			continue
		}
		seen[key] = true
		terms := tokenize(h.Title + "\n" + h.Heading + "\n" + h.Text)
		h.Score, h.KeywordScore, h.KeywordRank, h.VectorRank = 0, 0, 0, 0
		if row.Vector != nil {
			h.VectorScore = 0
		}
		chunks = append(chunks, chunk{h, frequencies(terms), len(terms), row.Vector})
	}
	words := tokenize(q.Text)
	slices.Sort(words)
	offline := false
	switch model.(type) {
	case HashEmbedder, *HashEmbedder:
		offline = true
	}
	return rank(ctx, chunks, slices.Compact(words), vector, q.TopK, offline)
}
