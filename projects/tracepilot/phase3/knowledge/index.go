// Package knowledge 演示授权范围内的小型混合检索。检索结果只供提出核查建议。
package knowledge

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Document 来自后端配置的可信发布清单。状态不能由模型或查询用户指定。
type Document struct {
	Workspace    string    `json:"workspace"`
	Service      string    `json:"service"`
	Source       string    `json:"source"`
	Version      int       `json:"version"`
	Title        string    `json:"title"`
	Topic        string    `json:"topic"`
	DocumentType string    `json:"document_type"`
	Status       string    `json:"status"`
	ExpiresAt    time.Time `json:"expires_at,omitempty"`
	Body         string    `json:"body"`
}

// Workspace、Service、At 必须由调用方从已授权任务和可信时钟取得。
// 查询正文来自用户问题和经过筛选的现场信号。
type Query struct {
	Workspace, Service, Text, Topic, DocumentType string
	TopK                                          int
	At                                            time.Time
}

// Hit 的两个名次从 1 开始，0 表示该路未命中。Ordinal 从 0 开始。
// Score 是 RRF 分，不能当故障发生的概率。
type Hit struct {
	Source       string  `json:"source"`
	Title        string  `json:"title"`
	Version      int     `json:"version"`
	Ordinal      int     `json:"ordinal"`
	Heading      string  `json:"heading"`
	Text         string  `json:"text"`
	Topic        string  `json:"topic"`
	DocumentType string  `json:"document_type"`
	Model        string  `json:"model"`
	KeywordRank  int     `json:"keyword_rank"`
	VectorRank   int     `json:"vector_rank"`
	KeywordScore float64 `json:"keyword_score"`
	VectorScore  float64 `json:"vector_score"`
	Score        float64 `json:"score"`
}

//go:embed documents.json
var defaults []byte

func DefaultDocuments() []Document {
	docs, err := ReadDocuments(bytes.NewReader(defaults))
	if err != nil {
		panic(err)
	} // 构建时随包发布的清单也经过测试。
	return docs
}

const maxBytes = 2 << 20

func ReadDocuments(r io.Reader) ([]Document, error) {
	raw, err := io.ReadAll(io.LimitReader(r, maxBytes+1))
	if err != nil || len(raw) > maxBytes || !utf8.Valid(raw) {
		return nil, errors.New("手册清单必须是最多 2 MiB 的 UTF-8 JSON")
	}
	decoder := json.NewDecoder(bytes.NewReader(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf"))))
	decoder.DisallowUnknownFields()
	var docs []Document
	if decoder.Decode(&docs) != nil || docs == nil || decoder.Decode(new(any)) != io.EOF {
		return nil, errors.New("手册清单应为字段有效的 JSON 数组")
	}
	if err := validateManifest(docs); err != nil {
		return nil, err
	}
	return docs, nil
}

var (
	topics     = []string{"latency", "connection_pool", "rate_limit", "release", "other"}
	identifier = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
)

type sourceKey struct{ workspace, service, source string }

func (d Document) key() sourceKey            { return sourceKey{d.Workspace, d.Service, d.Source} }
func (d Document) expired(at time.Time) bool { return !d.ExpiresAt.IsZero() && !at.Before(d.ExpiresAt) }

func validateManifest(docs []Document) error {
	if len(docs) > 512 {
		return errors.New("教学版最多装载 512 份手册")
	}
	seen := map[struct {
		sourceKey
		version int
	}]bool{}
	total := 0
	for _, d := range docs {
		total += len(d.Body)
		if !identifier.MatchString(d.Workspace) || !identifier.MatchString(d.Service) || !identifier.MatchString(d.Source) ||
			d.Version < 1 || strings.TrimSpace(d.Title) == "" || len(d.Title) > 512 || strings.TrimSpace(d.Body) == "" || total > maxBytes ||
			!slices.Contains(topics, d.Topic) || (d.DocumentType != "runbook" && d.DocumentType != "postmortem") ||
			(d.Status != "published" && d.Status != "draft" && d.Status != "archived") {
			return errors.New("手册范围、版本、内容、主题、类型或发布状态无效")
		}
		key := struct {
			sourceKey
			version int
		}{d.key(), d.Version}
		if seen[key] {
			return errors.New("同一来源的版本号重复")
		}
		seen[key] = true
	}
	return nil
}

type chunk struct {
	hit    Hit
	counts map[string]int
	length int
	vector []float64
}

type edition struct {
	version int
	expires time.Time
	chunks  []chunk
}

type Index struct {
	mu     sync.RWMutex
	model  Embedder
	dim    int
	active map[sourceKey]edition
}

// New 先选最高已发布版本，再过滤到期版本。新版过期时不能自动恢复旧手册。
func New(ctx context.Context, docs []Document, emb Embedder) (*Index, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := validateManifest(docs); err != nil {
		return nil, err
	}
	if emb == nil {
		emb = HashEmbedder{}
	}
	idx := &Index{model: emb, active: make(map[sourceKey]edition)}
	latest := map[sourceKey]int{}
	for _, d := range docs {
		if d.Status == "published" {
			latest[d.key()] = max(d.Version, latest[d.key()])
		}
	}
	for _, d := range docs {
		if d.Status != "published" || d.Version != latest[d.key()] {
			continue
		}
		if d.expired(time.Now()) {
			idx.active[d.key()] = edition{version: d.Version, expires: d.ExpiresAt}
			continue
		}
		if err := idx.Publish(ctx, d); err != nil {
			return nil, err
		}
	}
	return idx, nil
}

// Publish 在事务外完成分块和向量化，提交时再检查版本。读取者只能看到完整的一个版本。
// 这里的事务是进程内临界区。更新源清单后重建索引才能在重启后保留变更。
func (idx *Index) Publish(ctx context.Context, d Document) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := validateManifest([]Document{d}); err != nil {
		return err
	}
	if d.Status != "published" || d.expired(time.Now()) {
		return errors.New("只可发布已审核且未到期的手册")
	}
	idx.mu.RLock()
	version := idx.active[d.key()].version
	idx.mu.RUnlock()
	if d.Version <= version {
		return errors.New("发布版本必须递增")
	}
	record := edition{version: d.Version, expires: d.ExpiresAt}
	parts := sections(d.Body)
	if len(parts) == 0 || len(parts) > 1024 {
		return errors.New("手册分块数量无效")
	}
	dim := 0
	for batch := range slices.Chunk(parts, 16) {
		texts := make([]string, len(batch))
		for j, p := range batch {
			texts[j] = d.Title + "\n" + p.heading + "\n" + p.text
		}
		vectors, err := encode(ctx, idx.model, texts, dim)
		if err != nil {
			return err
		}
		dim = len(vectors[0])
		for j, p := range batch {
			terms := tokenize(texts[j])
			h := Hit{Source: d.Source, Title: d.Title, Version: d.Version, Ordinal: len(record.chunks),
				Heading: p.heading, Text: p.text, Topic: d.Topic, DocumentType: d.DocumentType, Model: idx.model.Model()}
			record.chunks = append(record.chunks, chunk{h, frequencies(terms), len(terms), vectors[j]})
		}
	}
	idx.mu.Lock()
	defer idx.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if d.Version <= idx.active[d.key()].version || d.expired(time.Now()) {
		return errors.New("版本已失效或被替换")
	}
	if idx.dim != 0 && idx.dim != dim {
		return errors.New("向量维度变化，需重建索引")
	}
	idx.dim = dim
	idx.active[d.key()] = record
	return nil
}

type part struct{ heading, text string }

// 按 Markdown 标题分段，段内每块最多 400 个 Unicode 字符，相邻块重叠 60 字。
// 这里用字符近似调节上下文成本，不冒充供应商的 Token 数。
func sections(body string) []part {
	var out []part
	var heading string
	var lines []string
	flush := func() {
		content := []rune(strings.TrimSpace(strings.Join(lines, "\n")))
		lines = nil
		for len(content) > 0 {
			n := min(400, len(content))
			if text := strings.TrimSpace(string(content[:n])); text != "" {
				out = append(out, part{heading, text})
			}
			if n == len(content) {
				break
			}
			content = content[n-60:]
		}
	}
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimSpace(line)
		hashes, rest, ok := strings.Cut(line, " ")
		if ok && len(hashes) >= 1 && len(hashes) <= 6 && strings.Trim(hashes, "#") == "" && len(rest) <= 512 {
			flush()
			heading = strings.TrimSpace(rest)
			continue
		}
		lines = append(lines, line)
	}
	flush()
	return out
}
