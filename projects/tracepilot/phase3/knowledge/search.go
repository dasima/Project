package knowledge

import (
	"cmp"
	"context"
	"errors"
	"math"
	"slices"
	"strings"
	"time"
	"unicode"
)

// 中文按连续两字切分。"首字节" 得到 "首字" 和 "字节"。
// 保留 ASCII 错误码和字段名，避免把 upstream_timeout 拆散。
func tokenize(text string) []string {
	var tokens []string
	var word strings.Builder
	var prev rune
	var count int
	flush := func() {
		if word.Len() > 0 {
			tokens = append(tokens, word.String())
			word.Reset()
		}
		if count == 1 {
			tokens = append(tokens, string(prev))
		}
		count = 0
	}
	for _, r := range strings.ToLower(text) {
		if unicode.Is(unicode.Han, r) {
			if word.Len() > 0 {
				flush()
			}
			if count > 0 {
				tokens = append(tokens, string([]rune{prev, r}))
			}
			prev = r
			count++
		} else if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' {
			if count > 0 {
				flush()
			}
			word.WriteRune(r)
		} else {
			flush()
		}
	}
	flush()
	return tokens
}

func frequencies(words []string) map[string]int {
	m := make(map[string]int)
	for _, w := range words {
		m[w]++
	}
	return m
}

// Search 先按授权、主题、类型和有效期过滤候选，再在这个子集上计算文档频率。
// 因此另一个工作区增删文档不会改变本次召回的得分和排名。
func (idx *Index) Search(ctx context.Context, q Query) ([]Hit, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !identifier.MatchString(q.Workspace) || !identifier.MatchString(q.Service) || q.TopK < 1 || q.TopK > 5 ||
		(q.Topic != "" && !slices.Contains(topics, q.Topic)) || !slices.Contains([]string{"", "all", "runbook", "postmortem"}, q.DocumentType) ||
		len(q.Text) > 16<<10 || strings.TrimSpace(q.Text) == "" {
		return nil, errors.New("检索范围、问题、主题、文档类型或 top_k 无效")
	}
	terms := tokenize(q.Text)
	if len(terms) == 0 {
		return []Hit{}, nil
	}
	slices.Sort(terms)
	terms = slices.Compact(terms)
	getCandidates := func() ([]chunk, int) {
		idx.mu.RLock()
		defer idx.mu.RUnlock()
		at := q.At
		if at.IsZero() {
			at = time.Now()
		}
		var candidates []chunk
		for k, rec := range idx.active {
			if k.workspace != q.Workspace || k.service != q.Service || (!rec.expires.IsZero() && !at.Before(rec.expires)) {
				continue
			}
			for _, c := range rec.chunks {
				if q.Topic != "" && c.hit.Topic != q.Topic {
					continue
				}
				if q.DocumentType != "" && q.DocumentType != "all" && c.hit.DocumentType != q.DocumentType {
					continue
				}
				candidates = append(candidates, c)
			}
		}
		return candidates, idx.dim
	}
	chunks, dim := getCandidates()
	if len(chunks) == 0 {
		return []Hit{}, nil
	}
	vectors, err := encode(ctx, idx.model, []string{q.Text}, dim)
	if err != nil {
		return nil, err
	}
	// 为避免在外部请求期间切换版本后返回旧内容，重新取一次不可变快照。
	chunks, _ = getCandidates()
	offline := false
	switch idx.model.(type) {
	case HashEmbedder, *HashEmbedder:
		offline = true
	}
	return rank(ctx, chunks, terms, vectors[0], q.TopK, offline)
}

func rank(ctx context.Context, chunks []chunk, terms []string, v []float64, k int, offline bool) ([]Hit, error) {
	df := make(map[string]int)
	var total int
	for _, c := range chunks {
		total += c.length
		for term := range c.counts {
			df[term]++
		}
	}
	n := float64(len(chunks))
	mean := float64(total) / max(1, n)
	const k1, b = 1.2, 0.75
	hits := make([]Hit, 0, len(chunks))
	for _, c := range chunks {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		h := c.hit
		// BM25 使用逆文档频率、词频饱和和长度归一化。按有序查询词累加以确保重放一致。
		for _, word := range terms {
			tf := float64(c.counts[word])
			if tf == 0 {
				continue
			}
			docs := float64(df[word])
			idf := math.Log(1 + (n-docs+0.5)/(docs+0.5))
			h.KeywordScore += idf * tf * (k1 + 1) / (tf + k1*(1-b+b*float64(c.length)/mean))
		}
		// 离线哈希不表达语义，无匹配词时的正余弦只能是哈希碰撞。
		if offline && h.KeywordScore == 0 {
			continue
		}
		for j, x := range c.vector {
			h.VectorScore += x * v[j]
		}
		h.VectorScore = max(-1, min(1, h.VectorScore))
		if h.KeywordScore > 0 || h.VectorScore > 0 {
			hits = append(hits, h)
		}
	}
	// 两个通道的分数单位不同。RRF 只累加正分命中的 1/(60 + rank)。
	byScore := func(score func(Hit) float64) {
		slices.SortFunc(hits, func(a, b Hit) int {
			return cmp.Or(cmp.Compare(score(b), score(a)), cmp.Compare(a.Source, b.Source), cmp.Compare(a.Ordinal, b.Ordinal))
		})
	}
	byScore(func(h Hit) float64 { return h.KeywordScore })
	for j := range hits {
		if hits[j].KeywordScore > 0 {
			hits[j].KeywordRank = j + 1
			hits[j].Score += 1 / float64(60+j+1)
		}
	}
	byScore(func(h Hit) float64 { return h.VectorScore })
	for j := range hits {
		if hits[j].VectorScore > 0 {
			hits[j].VectorRank = j + 1
			hits[j].Score += 1 / float64(60+j+1)
		}
	}
	byScore(func(h Hit) float64 { return h.Score })
	return hits[:min(k, len(hits))], nil
}
