package knowledge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"math"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"time"
)

// Embedder 必须并发安全，按输入顺序返回向量，建库和检索必须使用同一模型。
type Embedder interface {
	Model() string
	Embed(context.Context, []string) ([][]float64, error)
}

// HashEmbedder 在 1024 维空间累加字词的有符号哈希。适于离线演示，无法理解同义词。
type HashEmbedder struct{}

func (HashEmbedder) Model() string { return "local-fnv1a-1024-v1" }
func (HashEmbedder) Embed(ctx context.Context, texts []string) ([][]float64, error) {
	vectors := make([][]float64, len(texts))
	for i, text := range texts {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		v := make([]float64, 1024)
		for _, term := range tokenize(text) {
			fn := fnv.New32a()
			_, _ = fn.Write([]byte(term))
			h := fn.Sum32()
			if h>>31 == 0 {
				v[h%1024]++
			} else {
				v[h%1024]--
			}
		}
		vectors[i] = v
	}
	return vectors, nil
}

// 统一防止零向量、NaN、维数漂移和数量不匹配污染索引。归一化后点积即余弦。
func encode(ctx context.Context, emb Embedder, texts []string, dim int) ([][]float64, error) {
	raw, err := emb.Embed(ctx, texts)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(raw) != len(texts) {
		return nil, errors.New("向量数量与输入不符")
	}
	out := make([][]float64, len(raw))
	for j, vec := range raw {
		if dim == 0 {
			dim = len(vec)
		}
		if dim == 0 || dim > 16384 || len(vec) != dim {
			return nil, errors.New("向量维度不一致或超限")
		}
		var sum float64
		for _, v := range vec {
			sum += v * v
		}
		if sum == 0 || math.IsNaN(sum) || math.IsInf(sum, 0) {
			return nil, errors.New("无效向量")
		}
		norm := math.Sqrt(sum)
		out[j] = slices.Clone(vec)
		for k := range vec {
			out[j][k] /= norm
		}
	}
	return out, nil
}

type HTTPEmbedder struct {
	endpoint, model, key string
	client               *http.Client
}

// NewHTTPEmbedder 只允许显式指定的 /embeddings 地址。调用者自行确认数据传输许可。
func NewHTTPEmbedder(endpoint, model, key string) (*HTTPEmbedder, error) {
	u, err := url.Parse(endpoint)
	if err != nil || len(endpoint) > 2048 || u.Hostname() == "" || u.User != nil || strings.ContainsAny(endpoint, "?#") || !strings.HasSuffix(u.Path, "/embeddings") {
		return nil, errors.New("请提供无凭据和查询参数的完整 /embeddings 地址")
	}
	host, _ := netip.ParseAddr(u.Hostname())
	local := host.IsLoopback() || strings.EqualFold(u.Hostname(), "localhost")
	if u.Scheme != "https" && !(local && u.Scheme == "http") {
		return nil, errors.New("远端向量接口需要 HTTPS")
	}
	if strings.TrimSpace(model) == "" || len(model) > 256 || len(key) > 4096 || strings.ContainsAny(model+key, "\r\n") {
		return nil, errors.New("模型或凭据格式无效")
	}
	c := &http.Client{Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return &HTTPEmbedder{endpoint, model, key, c}, nil
}

func (e *HTTPEmbedder) Model() string { return e.model }

func (e *HTTPEmbedder) Embed(ctx context.Context, texts []string) ([][]float64, error) {
	if len(texts) == 0 || len(texts) > 16 {
		return nil, errors.New("每批次需要 1 至 16 个输入")
	}
	payload, err := json.Marshal(map[string]any{"model": e.model, "input": texts, "encoding_format": "float"})
	if err != nil || len(payload) > 512<<10 {
		return nil, errors.New("向量请求过大")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, e.endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, errors.New("向量请求无效")
	}
	req.Header.Set("Content-Type", "application/json")
	if e.key != "" {
		req.Header.Set("Authorization", "Bearer "+e.key)
	}
	res, err := e.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("向量接口连接失败或超时")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, fmt.Errorf("向量接口 HTTP %d", res.StatusCode)
	}
	const limit = 8 << 20
	raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	var reply struct {
		Data []struct {
			Index     *int      `json:"index"`
			Embedding []float64 `json:"embedding"`
		} `json:"data"`
	}
	if err != nil || len(raw) > limit || json.Unmarshal(raw, &reply) != nil || len(reply.Data) != len(texts) {
		return nil, errors.New("向量响应损坏、超限或数量不匹配")
	}
	// 批量接口可能乱序返回。按 index 重建，重复或遗漏时整批失败。
	out := make([][]float64, len(texts))
	for _, row := range reply.Data {
		if row.Index == nil || *row.Index < 0 || *row.Index >= len(texts) || out[*row.Index] != nil || len(row.Embedding) == 0 {
			return nil, errors.New("向量输入编号或内容无效")
		}
		out[*row.Index] = row.Embedding
	}
	return out, nil
}
