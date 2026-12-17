// Package inference implements the project-scoped data plane.
package inference

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"chy/gateway/internal/provider"
	"chy/gateway/internal/router"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

type Config struct {
	DB       *pgxpool.Pool
	Redis    *redis.Client
	HMACKey  []byte
	Accounts map[string]provider.Account
	Router   *router.Router
	Dev      bool
	Client   *http.Client
}
type Server struct{ Config }

func New(c Config) *Server {
	if c.Router == nil {
		c.Router, _ = router.New(router.Config{})
	}
	return &Server{c}
}

type object = map[string]any
type identity struct {
	tenant, project, key, region string
	rpm, concurrent              int
}
type fault struct {
	status        int
	code, message string
}

var (
	bad       = fault{400, "invalid_request", "请检查协议、请求体、上下文长度及幂等键。"}
	unauth    = fault{401, "unauthorized", "项目密钥无效或已过期。"}
	forbidden = fault{403, "forbidden", "项目、模型或地区未获授权。"}
	missing   = fault{404, "not_found", "请求不存在或不可见。"}
	busy      = fault{503, "service_unavailable", "服务暂不可用，请先核对请求状态。"}
	noFunds   = fault{402, "insufficient_balance", "项目可用余额不足。"}
	limited   = fault{429, "rate_limited", "请求频率或并发超过当前分组配额。"}
	timeout   = fault{504, "upstream_timeout", "上游超时，请查询请求状态。"}
	regionRE  = regexp.MustCompile(`^[A-Z]{2}$`)
)

func encode(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, native, stream bool, id string, f fault) {
	var body object
	if native {
		kind := map[int]string{400: "invalid_request_error", 401: "authentication_error", 402: "billing_error", 403: "permission_error", 409: "invalid_request_error", 413: "request_too_large", 429: "rate_limit_error", 503: "overloaded_error"}[f.status]
		if kind == "" {
			kind = "api_error"
		}
		body = object{"type": "error", "error": object{"type": kind, "message": f.message, "code": f.code}, "request_id": id}
	} else {
		body = object{"error": object{"code": f.code, "message": f.message, "request_id": id, "retryable": f.status == 429}}
	}
	if stream {
		b, _ := json.Marshal(body)
		_, _ = fmt.Fprintf(w, "event: error\ndata: %s\n\n", b)
		_ = http.NewResponseController(w).Flush()
		return
	}
	if f.status == 401 {
		w.Header().Set("WWW-Authenticate", "Bearer")
	}
	if f.status == 429 {
		w.Header().Set("Retry-After", "2")
	}
	encode(w, f.status, body)
}
func digest(key, data []byte) []byte {
	h := hmac.New(sha256.New, key)
	h.Write(data)
	return h.Sum(nil)
}
func credential(r *http.Request, native bool) string {
	auth, keys := r.Header.Values("Authorization"), r.Header.Values("X-Api-Key")
	if len(auth) > 1 || len(keys) > 1 || (!native && len(keys) != 0) {
		return ""
	}
	var token string
	if len(auth) == 1 {
		p := strings.Fields(auth[0])
		if len(p) != 2 || !strings.EqualFold(p[0], "Bearer") {
			return ""
		}
		token = p[1]
	}
	if len(keys) == 1 {
		if token != "" && token != keys[0] {
			return ""
		}
		token = keys[0]
	}
	if len(token) > 1024 {
		return ""
	}
	return token
}
func (s *Server) authenticate(ctx context.Context, r *http.Request, native bool) (identity, fault) {
	var p identity
	token := credential(r, native)
	if token == "" {
		return p, unauth
	}
	var active bool
	err := s.DB.QueryRow(ctx, `SELECT k.tenant_id::text,k.project_id::text,k.key_id::text,p.rpm_limit,p.concurrent_limit,
 t.status='active' AND p.status='active'
 FROM chy.api_keys k JOIN chy.projects p USING(tenant_id,project_id) JOIN chy.tenants t USING(tenant_id)
 WHERE k.key_hash=$1 AND k.hash_version=1 AND k.status='active' AND (k.expires_at IS NULL OR k.expires_at>now())`, digest(s.HMACKey, []byte(token))).Scan(&p.tenant, &p.project, &p.key, &p.rpm, &p.concurrent, &active)
	if errors.Is(err, pgx.ErrNoRows) {
		return p, unauth
	}
	if err != nil {
		return p, busy
	}
	if !active {
		return p, forbidden
	}
	p.region = "DEMO"
	if !s.Dev {
		p.region = r.Header.Get("X-Chy-Region")
		if len(r.Header.Values("X-Chy-Region")) != 1 || !regionRE.MatchString(p.region) {
			return p, forbidden
		}
	}
	return p, fault{}
}

func (s *Server) Register(mux *http.ServeMux) {
	for pattern, op := range map[string]string{
		"POST /v1/chat/completions": "chat", "POST /v1/messages": "messages", "POST /v1/messages/count_tokens": "count",
		"GET /v1/models": "models", "GET /v1/balance": "balance", "GET /v1/requests/{request_id}": "status",
	} {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			id := w.Header().Get("X-Request-Id")
			if id == "" {
				id = uuid.NewString()
				w.Header().Set("X-Request-Id", id)
			}
			native := op == "messages" || op == "count"
			ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
			defer cancel()
			p, f := s.authenticate(ctx, r, native)
			if f.status != 0 {
				fail(w, native, false, id, f)
				return
			}
			if r.Method == http.MethodPost {
				s.generate(ctx, w, r, p, op, id)
				return
			}
			lease, f := s.acquire(ctx, readPool(p), id)
			if f.status != 0 {
				fail(w, false, false, id, f)
				return
			}
			defer lease.release()
			v, f := s.read(ctx, r, p, op)
			if f.status != 0 {
				fail(w, false, false, id, f)
				return
			}
			encode(w, 200, v)
		})
	}
}
