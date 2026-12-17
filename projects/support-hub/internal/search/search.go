// Package search retrieves candidate questions from a snapshot of published FAQs.
// Scores are ranking signals. They do not authorize a transaction or an answer.
package search

import (
	"context"
	"math"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
)

type Doc struct {
	ID, Category, Title, Question string
	Variants, Keywords            []string
}
type Hit struct {
	ID    string  `json:"id"`
	Score float64 `json:"score"`
}
type Result struct {
	Hits      []Hit  `json:"hits"`
	Method    string `json:"method"`
	Ambiguous bool   `json:"ambiguous"`
}

type Engine struct {
	endpoint, model, key, rerank string
	enabled                      bool
	client                       *http.Client
	build                        chan struct{}
	mu                           sync.RWMutex
	cache                        map[string][]float64
	retryAfter                   time.Time
}

var workspaceName = regexp.MustCompile("^[a-zA-Z0-9-]{1,63}$")

// New deliberately requires an explicit opt-in as well as credentials.
func New() *Engine {
	cfg := func(name string) string { return strings.TrimSpace(os.Getenv(name)) }
	e := &Engine{
		enabled: cfg("SUPPORT_SEARCH") == "bailian",
		client:  &http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		build:   make(chan struct{}, 1),
	}
	ws, key := cfg("BAILIAN_WORKSPACE_ID"), cfg("DASHSCOPE_API_KEY")
	if e.enabled && workspaceName.MatchString(ws) && key != "" {
		e.endpoint = "https://" + ws + ".cn-beijing.maas.aliyuncs.com/compatible-mode/v1"
		e.key = key
		e.model = cfg("SUPPORT_EMBED_MODEL")
		if e.model == "" {
			e.model = "qwen3.7-text-embedding"
		}
		e.rerank = cfg("SUPPORT_RERANK_MODEL")
	}
	return e
}

func (e *Engine) Mode() string {
	if e.endpoint == "" {
		return "local"
	}
	if e.rerank != "" {
		return "bailian+llm"
	}
	return "bailian"
}

func normalize(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 0xff01 && r <= 0xff5e {
			r -= 0xfee0
		}
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			return unicode.ToLower(r)
		}
		return -1
	}, s)
}

func sortHits(h []Hit) {
	sort.Slice(h, func(i, j int) bool {
		if h[i].Score != h[j].Score {
			return h[i].Score > h[j].Score
		}
		return h[i].ID < h[j].ID
	})
}

func uncertain(h []Hit) bool {
	return len(h) == 0 || h[0].Score < 0.52 || len(h) > 1 && h[0].Score-h[1].Score < 0.08
}

// Rank takes a redacted question and only the documents visible to this user.
// A missing or slow provider never prevents the local suggestions from working.
func (e *Engine) Rank(ctx context.Context, q string, docs []Doc) Result {
	normalized := normalize(q)
	known := map[string]Doc{}
	h := make([]Hit, 0, len(docs))
	exact := false
	for _, d := range docs {
		if _, ok := known[d.ID]; ok || d.ID == "" || strings.TrimSpace(d.Question) == "" {
			continue
		}
		known[d.ID] = d
		score := lexical(normalized, d)
		exact = exact || score == 1
		h = append(h, Hit{d.ID, score})
	}
	sortHits(h)
	method := "local"
	vague := unclear(normalized)
	switch {
	case exact:
		method = "exact"
	case e.enabled && len(h) > 0 && normalized != "":
		method = "local-fallback"
		if e.endpoint != "" && !e.coolingDown() && safeQuestion(q, known) {
			c, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			if vectors, err := e.semantic(c, q, known); err == nil {
				for i, hit := range h {
					// Preserve strong keyword hits while letting semantic-only queries surface.
					cos := vectors[hit.ID]
					h[i].Score = math.Max(0.84*cos+0.16*hit.Score, 0.7*hit.Score+0.30*cos)
				}
				method = "hybrid"
				sortHits(h)
				if e.rerank != "" && (uncertain(h) || vague) && len(h) >= 3 {
					if e.reorder(c, q, h[:min(len(h), 6)], known) {
						method = "hybrid+llm"
						sortHits(h)
					}
				}
			} else if ctx.Err() == nil {
				e.backoff()
			}
		}
	}
	// Preserve the distinction between listening/watching history and downloads.
	if missingContext(normalized) && !exact {
		deletion := includes(normalized, "删除", "清空", "清除", "删掉")
		for i, hit := range h {
			if deletion && (hit.ID == "DL-04" || hit.ID == "PLAY-03") || !deletion && (hit.ID == "DL-01" || hit.ID == "PLAY-01") {
				h[i].Score = .48
			} else if hit.ID == "PLAY-02" && !deletion {
				h[i].Score = .40
			} else {
				h[i].Score = math.Min(hit.Score, .35)
			}
		}
		sortHits(h)
	}
	amb := uncertain(h) || vague && !exact
	// If nothing matches, offer general help topics across categories. Do not
	// present three unrelated, almost-zero token matches as a successful hit.
	if len(h) > 0 && h[0].Score < .18 && !exact {
		for i, hit := range h {
			switch hit.ID {
			case "PAY-01", "DUR-01", "FILE-01":
				h[i].Score = .18
			}
		}
		sortHits(h)
	}
	if exact {
		amb = len(h) > 1 && h[1].Score == 1
	}
	// Fill weak secondary suggestions from the same topic before unrelated ones.
	if len(h) > 0 {
		top := h[0]
		for i := 1; i < len(h); i++ {
			x := &h[i]
			if known[x.ID].Category == known[top.ID].Category && known[top.ID].Category != "" && top.Score > .25 && x.Score < .25 {
				x.Score = math.Min(.249, x.Score+.10)
			}
		}
		sortHits(h)
	}
	return Result{Hits: h[:min(3, len(h))], Method: method, Ambiguous: amb}
}

func includes(s string, candidates ...string) bool {
	for _, w := range candidates {
		if strings.Contains(s, w) {
			return true
		}
	}
	return false
}

func missingContext(q string) bool {
	return includes(q, "记录", "历史") && !includes(q, "播放", "看过", "视频", "看片", "观看", "下载", "缓存", "离线", "浏览", "订单", "支付", "充值", "扣费", "消费", "网盘", "云盘", "上传", "续费", "银行卡", "交易", "转账", "聊天")
}
func unclear(q string) bool {
	if missingContext(q) {
		return true
	}
	if includes(q, "扣钱", "扣了", "扣款", "付了", "支付成功") && includes(q, "高清", "权益", "看不了", "打不开", "不能用") {
		return true
	}
	return includes(q, "转人工", "人工客服", "找人工", "投诉", "人工服务")
}
