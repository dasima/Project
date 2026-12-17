package team

import (
	"encoding/json"
	"errors"
	"github.com/jackc/pgx/v5"
	"io"
	"mime"
	"net/http"
	"strings"

	"tracepilot/phase2"
	"tracepilot/phase3/knowledge"
	"tracepilot/phase4/benchmark"
	"tracepilot/phase5/vectorstore"
	"tracepilot/phase6/access"
	"tracepilot/phase6/auth"
	"tracepilot/phase6/feedback"
	"tracepilot/phase6/governance"
	"tracepilot/phase6/telemetry"
	"tracepilot/web"
)

type fields = map[string]any

func send(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func bad(w http.ResponseWriter, code int, msg string) { send(w, code, fields{"error": msg}) }
func finish(w http.ResponseWriter, v any, err error) {
	if err == nil {
		send(w, 200, v)
		return
	}
	switch {
	case errors.Is(err, governance.ErrQuota):
		bad(w, 429, err.Error())
	case errors.Is(err, phase2.ErrMissing), errors.Is(err, pgx.ErrNoRows):
		bad(w, 404, "当前任务不可见")
	case errors.Is(err, access.Denied), errors.Is(err, vectorstore.ErrDenied):
		bad(w, 403, "没有该操作的权限")
	case errors.Is(err, phase2.ErrConflict), errors.Is(err, vectorstore.ErrVersion):
		bad(w, 409, err.Error())
	case errors.Is(err, phase2.ErrInput):
		bad(w, 400, err.Error())
	default:
		bad(w, 422, "操作未完成，请检查输入、文档版本和数据源配置")
	}
}
func body(w http.ResponseWriter, r *http.Request, v any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 3<<20))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil || d.Decode(new(any)) != io.EOF {
		bad(w, 400, "请核对 JSON 字段与长度")
		return false
	}
	return true
}
func (a *App) Handler(addr string) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /metrics", telemetry.Metrics(a.DB))
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		if a.DB.Ping(r.Context()) != nil {
			bad(w, 503, "db")
			return
		}
		send(w, 200, fields{"ok": true})
	})
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(web.Team)
	})
	mux.HandleFunc("/v1/", a.route)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		secure := r.TLS != nil
		scheme := "http://"
		if secure {
			scheme = "https://"
		}
		if r.URL.Path != "/metrics" && r.Host != addr || r.Header.Get("Sec-Fetch-Site") == "cross-site" || r.Header.Get("Origin") != "" && r.Header.Get("Origin") != scheme+addr {
			bad(w, 403, "拒绝跨站请求")
			return
		}
		if r.Method != "GET" {
			typ, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if typ != "application/json" {
				bad(w, 415, "只接受 JSON")
				return
			}
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'")
		mux.ServeHTTP(w, r)
	})
}

func (a *App) route(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	op := r.Method + " " + r.URL.Path
	if op == "POST /v1/login" || op == "POST /v1/demo" {
		var input struct {
			Name     string `json:"name"`
			Password string `json:"password"`
		}
		if !body(w, r, &input) {
			return
		}
		if op == "POST /v1/demo" {
			if !a.Demo {
				bad(w, 403, "演示登录已关闭")
				return
			}
			input.Password = a.Passwords[input.Name]
		}
		token, err := auth.Login(ctx, a.DB, input.Name, input.Password)
		if err != nil {
			bad(w, 401, "账号或密码不正确")
			return
		}
		auth.Set(w, token, r.TLS != nil)
		send(w, 200, fields{"ok": true})
		return
	}
	user, err := auth.Current(r, a.DB)
	if err != nil {
		send(w, 401, fields{"demo": a.Demo, "error": "请登录"})
		return
	}
	if op == "POST /v1/logout" {
		err = auth.Logout(r, a.DB)
		auth.Set(w, "", r.TLS != nil)
		finish(w, fields{"ok": true}, err)
		return
	}
	if op == "GET /v1/me" {
		svcs, e := access.Services(ctx, a.DB, user)
		finish(w, fields{"user": user, "services": svcs, "live": a.Engine.Live != nil, "backend": a.Engine.KB.Backend(), "demo": a.Demo}, e)
		return
	}
	name := r.URL.Query().Get("service")
	if name == "" {
		name = "gateway"
	}
	svc, err := access.Check(ctx, a.DB, user, name)
	if err != nil {
		finish(w, nil, access.Denied)
		return
	}
	if r.Method != "GET" && !user.Write() {
		finish(w, nil, access.Denied)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/v1/eval/") {
		benchmark.Handler(a.DB, user.Workspace, svc.ID, user.ID, user.Write()).ServeHTTP(w, r)
		return
	}
	store, err := phase2.Scoped(a.DB, user.Workspace, user.ID, svc.ID)
	if err != nil {
		finish(w, nil, err)
		return
	}
	sc := vectorstore.Scope{Workspace: user.Workspace, Member: user.ID, Service: svc.ID}
	if strings.HasPrefix(r.URL.Path, "/v1/runs/") {
		a.task(w, r, store, user)
		return
	}
	switch op {
	case "POST /v1/runs":
		a.submit(w, r, store, user, svc)
		return
	case "GET /v1/runs":
		a.rows(w, r, `select id::text run_id,status,question,config->>'case' as "case",config->>'mode' as mode,config->'profile'->>'source' as source,created_at from runs where workspace_id=$1 and service_id=$2 and owner_id=$3 order by created_at desc limit 100`, user.Workspace, svc.ID, user.ID)
		return
	case "GET /v1/docs":
		d, e := a.Engine.KB.List(ctx, sc)
		finish(w, d, e)
		return
	case "GET /v1/stats":
		a.stats(w, r, user, svc)
		return
	}
	if !user.Admin() {
		finish(w, nil, access.Denied)
		return
	}
	switch op {
	case "POST /v1/docs":
		var d knowledge.Document
		if !body(w, r, &d) {
			return
		}
		d.Title = governance.Clean(d.Title)
		d.Body = governance.Clean(d.Body)
		err = a.Engine.KB.Import(ctx, sc, d)
	case "POST /v1/docs/expire":
		var d struct{ Source string }
		if !body(w, r, &d) {
			return
		}
		err = a.Engine.KB.Expire(ctx, sc, d.Source)
	case "POST /v1/docs/rebuild":
		err = a.Engine.KB.Rebuild(ctx, sc)
	case "GET /v1/access":
		a.rows(w, r, `select a.member_id::text,username as name,role,daily,max_active,coalesce((select jsonb_agg(s.name order by s.name) from services s join service_grants g on s.workspace_id=g.workspace_id and s.id=g.service_id where s.workspace_id=a.workspace_id and g.member_id=a.member_id and g.revoked_at is null),'[]') services from accounts a where a.workspace_id=$1 order by name`, user.Workspace)
		return
	case "POST /v1/access":
		var c access.Change
		if !body(w, r, &c) {
			return
		}
		err = access.ChangeAccess(ctx, a.DB, user, c)
	case "GET /v1/feedback":
		a.rows(w, r, `select f.run_id::text,rating,note,review from feedback f join runs r on (f.workspace_id,f.run_id)=(r.workspace_id,r.id) where f.workspace_id=$1 and r.service_id=$2 order by f.updated_at desc limit 100`, user.Workspace, svc.ID)
		return
	case "POST /v1/feedback":
		var f feedback.Input
		if !body(w, r, &f) {
			return
		}
		err = feedback.Review(ctx, a.DB, user, svc.ID, f)
	default:
		bad(w, 404, "接口不存在")
		return
	}
	finish(w, fields{"ok": true}, err)
}
func (a *App) rows(w http.ResponseWriter, r *http.Request, query string, args ...any) {
	var result json.RawMessage
	err := a.DB.QueryRow(r.Context(), "select coalesce(jsonb_agg(to_jsonb(t)),'[]') from ("+query+") t", args...).Scan(&result)
	finish(w, result, err)
}
func (a *App) stats(w http.ResponseWriter, r *http.Request, u auth.User, svc access.Service) {
	ctx := r.Context()
	var data fields
	err := a.DB.QueryRow(ctx, `with tasks as (select * from runs where workspace_id=$1 and service_id=$2),
 people as (select owner_id,count(distinct (created_at at time zone 'Asia/Shanghai')::date) d from tasks group by owner_id),
 usage as (select sum(input_tokens+output_tokens) tokens,count(*) filter(where input_tokens is null or output_tokens is null) as missing,
  sum(cost) filter(where currency='CNY') cny,sum(cost) filter(where currency='USD') usd,
  count(*) filter(where cost is null and (r.config->'profile'->>'live')::boolean) unpriced from tasks r join steps s on r.workspace_id=s.workspace_id and r.id=s.run_id where s.kind='model' and (s.status in ('succeeded','failed','unknown') or r.status='cancelled'))
 select jsonb_build_object('users',(select count(*) from people),'repeat_users',(select count(*) from people where d>1),'runs',count(*),'succeeded',count(*) filter(where status='succeeded'),'failed',count(*) filter(where status='failed'),'waiting_review',count(*) filter(where status='waiting_review'),'p95_ms',coalesce(round((percentile_disc(0.95) within group(order by extract(epoch from finished_at-created_at)*1000))::numeric),0),'tokens',(select tokens from usage),'unknown',(select missing from usage),'unpriced',(select unpriced from usage),'known_cny',(select cny from usage),'known_usd',(select usd from usage)) from tasks`, u.Workspace, svc.ID).Scan(&data)
	if err == nil {
		data["health"] = a.Engine.Mon.Health(ctx)
	}
	finish(w, data, err)
}
func (a *App) task(w http.ResponseWriter, r *http.Request, s *phase2.Store, u auth.User) {
	parts := strings.Split(strings.TrimPrefix(r.URL.Path, "/v1/runs/"), "/")
	id := parts[0]
	action := ""
	if len(parts) == 2 {
		action = parts[1]
	} else if len(parts) != 1 {
		bad(w, 404, "找不到任务")
		return
	}
	ctx := r.Context()
	var err error
	switch r.Method + " " + action {
	case "GET ":
	case "GET events":
		r.SetPathValue("id", id)
		s.Stream(w, r, func() bool { v, e := auth.Current(r, a.DB); return e == nil && v.ID == u.ID })
		return
	case "POST cancel":
		err = s.Decide(ctx, id, "cancel", "", 0)
	case "POST review":
		var v struct {
			Decision, Reason string
			Seq              int64 `json:"last_seq"`
		}
		if !body(w, r, &v) {
			return
		}
		if v.Decision == "cancel" {
			v.Decision = "abort"
		} else if v.Decision != "resume" {
			finish(w, nil, phase2.ErrInput)
			return
		}
		err = s.Decide(ctx, id, v.Decision, governance.Clean(v.Reason), v.Seq)
	case "PUT feedback":
		var v feedback.Input
		if !body(w, r, &v) {
			return
		}
		err = s.Feedback(ctx, id, v.Rating, governance.Clean(v.Note))
	default:
		bad(w, 404, "接口不存在")
		return
	}
	if err != nil {
		finish(w, nil, err)
		return
	}
	data, err := s.Get(ctx, id)
	finish(w, data, err)
}
