package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"supporthub/internal/search"
	"supporthub/internal/store"
)

//go:embed dist
var assets embed.FS

type app struct {
	cfg                  *runtimeConfig
	db                   *store.Store
	engine               *search.Engine
	token, pass, storage string
	demo                 bool
}
type M = map[string]any
type Input struct {
	Source                                                              string
	ID, Query, TurnID, ReplyID, ClientID, State, Note, Answer, Password string
	Action                                                              string `json:"action"`
	Stars                                                               int
	Resolved                                                            *bool
	Doc                                                                 Knowledge
	Rules
}

func write(w http.ResponseWriter, n int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(n)
	_ = json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, n int, s string) { write(w, n, M{"error": s}) }
func cookie(r *http.Request, n string) string {
	if c, e := r.Cookie(n); e == nil {
		return c.Value
	}
	return ""
}
func (a *app) set(w http.ResponseWriter, r *http.Request, n, v string, age int) {
	http.SetCookie(w, &http.Cookie{Name: n, Value: v, Path: "/api/", HttpOnly: true, Secure: a.external() || r.TLS != nil, SameSite: http.SameSiteStrictMode, MaxAge: age})
}
func digest(v string) string { h := sha256.Sum256([]byte(v)); return hex.EncodeToString(h[:]) }
func (s *State) turn(id, session string) *Turn {
	for i := range s.Turns {
		if s.Turns[i].ID == id && (session == "" || session == s.Turns[i].Session) {
			return &s.Turns[i]
		}
	}
	return nil
}
func view(t *Turn) M {
	replies := []M{}
	choices := []M{}
	for _, c := range t.Choices {
		choices = append(choices, M{"id": c.ID, "question": c.Question, "category": c.Category})
	}
	for _, r := range t.Replies {
		replies = append(replies, M{"id": r.ID, "knowledgeId": r.KnowledgeID, "answer": r.Answer, "author": r.Author, "createdAt": r.Created, "stars": r.Stars, "resolved": r.Resolved})
	}
	return M{"id": t.ID, "query": t.Query, "createdAt": t.Created, "choices": choices, "replies": replies, "ambiguous": t.Ambiguous, "handoff": t.Handoff}
}
func (a *app) api(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if !a.allowed(r) {
		fail(w, 403, "请求来源无效")
		return
	}
	sid := a.browserSession(w, r)
	admin := a.demo || a.verify(cookie(r, "cloud_ops"), sid, time.Now())
	path := strings.TrimPrefix(r.URL.Path, "/api")
	var x Input
	if r.Method == "POST" {
		var target any = &x
		if path == "/ops/rules" {
			target = &x.Rules
		}
		if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") || json.NewDecoder(http.MaxBytesReader(w, r.Body, 64000)).Decode(target) != nil {
			fail(w, 400, "请检查输入格式")
			return
		}
		switch path {
		case "/login":
			if a.pass == "" || subtle.ConstantTimeCompare([]byte(x.Password), []byte(a.pass)) != 1 {
				time.Sleep(300 * time.Millisecond)
				fail(w, 401, "运营口令不正确")
				return
			}
			a.set(w, r, "cloud_ops", a.issue(sid, time.Now()), 28800)
			write(w, 200, M{"ok": true})
			return
		case "/logout":
			a.set(w, r, "cloud_ops", "", -1)
			write(w, 200, M{"ok": true})
			return
		}
	} else if r.Method != "GET" {
		fail(w, 405, "方法不允许")
		return
	}
	if strings.HasPrefix(path, "/ops/") && !admin {
		fail(w, 401, "请先登录运营后台")
		return
	}
	ctx := r.Context()
	for tries := 0; tries < 4; tries++ {
		data, rev, e := a.db.Load(ctx)
		var s State
		if e != nil || json.Unmarshal(data, &s) != nil {
			fail(w, 503, "无法读取服务数据")
			return
		}
		if r.Method == "GET" {
			switch path {
			case "/home":
				turns := []M{}
				faqs := []M{}
				for _, t := range s.Turns {
					if t.Session == sid {
						turns = append(turns, view(&t))
					}
				}
				for _, d := range s.published() {
					faqs = append(faqs, M{"id": d.ID, "category": d.Category, "title": d.Title, "question": d.Question})
				}
				write(w, 200, M{"turns": turns, "faqs": faqs, "admin": admin, "demo": a.demo, "mode": a.engine.Mode()})
			case "/ops/state":
				for i := range s.Turns {
					s.Turns[i].Session = ""
					s.Turns[i].ClientID = ""
				}
				write(w, 200, M{"knowledge": s.Knowledge, "turns": s.Turns, "rules": s.Rules, "reviews": s.Reviews, "mode": a.engine.Mode(), "storage": a.storage})
			default:
				fail(w, 404, "未找到资源")
			}
			return
		}
		out, err := a.apply(ctx, &s, path, x, sid)
		if err != nil {
			fail(w, 400, err.Error())
			return
		}
		b, err := json.Marshal(s)
		if err == nil {
			_, err = a.db.Save(ctx, b, rev)
		}
		if errors.Is(err, store.ErrConflict) {
			continue
		}
		if err != nil {
			fail(w, 503, "写入失败，请重试")
			return
		}
		write(w, 200, out)
		return
	}
	fail(w, 409, "数据更新频繁，请重试")
}
func (a *app) answer(ctx context.Context, s *State, t *Turn, id string, explicit bool) error {
	n := len(t.Replies)
	if err := s.answer(t, id, explicit); err != nil {
		return err
	}
	if len(t.Replies) == n {
		return nil
	}
	r := &t.Replies[n]
	if r.Blocked == nil {
		r.Advisory = a.engine.Audit(ctx, s.find(id).Question, r.Answer)
		if r.Advisory == "疑似答非所问" || r.Advisory == "指引不清" {
			s.review(t, r.ID, "模型复核建议："+r.Advisory)
		}
	}
	return nil
}
func (a *app) apply(ctx context.Context, s *State, path string, x Input, sid string) (M, error) {
	bad := func(v string) (M, error) { return nil, errors.New(v) }
	ok := M{"ok": true}
	switch path {
	case "/ask":
		q := mask(x.Query)
		if q == "" || utf8.RuneCountInString(q) > 500 || x.ClientID == "" || len(x.ClientID) > 80 {
			return bad("请输入 1 到 500 字的问题")
		}
		for _, t := range s.Turns {
			if t.Session == sid && t.ClientID == x.ClientID {
				if q != t.Query {
					return bad("重复请求与原问题不一致")
				}
				return view(&t), nil
			}
		}
		t := Turn{ID: uid(), Session: sid, ClientID: x.ClientID, Query: q, Created: time.Now(), Replies: []Reply{}, Choices: []Choice{}}
		switch x.Source {
		case "wechat", "android", "ios", "harmony", "mobile", "pc":
			t.Source = x.Source
		default:
			t.Source = "web"
		}
		res := a.engine.Rank(ctx, q, s.published())
		t.Method = res.Method
		t.Ambiguous = res.Ambiguous
		for _, hit := range res.Hits {
			k := s.find(hit.ID)
			t.Choices = append(t.Choices, Choice{k.ID, k.Question, k.Category, hit.Score, k.Version})
		}
		if len(t.Choices) != 3 {
			return bad("当前没有足够的可用知识，请联系运营人员")
		}
		if t.Ambiguous {
			s.review(&t, "", "需澄清")
		} else if err := a.answer(ctx, s, &t, t.Choices[0].ID, false); err != nil {
			return nil, err
		}
		if strings.Contains(q, "转人工") || strings.Contains(q, "人工客服") {
			t.Handoff = true
			t.RequestedAt = &t.Created
			s.review(&t, "", "转人工")
		}
		s.Turns = append([]Turn{t}, s.Turns...)
		return view(&t), nil
	case "/choose", "/feedback", "/handoff":
		t := s.turn(x.TurnID, sid)
		if t == nil {
			return bad("找不到这条咨询")
		}
		if path == "/choose" {
			if err := a.answer(ctx, s, t, x.ID, true); err != nil {
				return nil, err
			}
			if t.Selected == "" {
				t.Selected = x.ID
			}
		} else if path == "/handoff" {
			if !t.Handoff {
				t.Handoff = true
				if t.RequestedAt == nil {
					now := time.Now()
					t.RequestedAt = &now
				}
				s.review(t, "", "转人工")
			}
		} else {
			if x.Stars < 0 || x.Stars > 5 {
				return bad("星级超出范围")
			}
			for i := range t.Replies {
				r := &t.Replies[i]
				if r.ID != x.ReplyID {
					continue
				}
				same := r.Stars == x.Stars && (r.Resolved == nil && x.Resolved == nil || r.Resolved != nil && x.Resolved != nil && *x.Resolved == *r.Resolved)
				if same {
					return view(t), nil
				}
				if x.Resolved == nil || !*x.Resolved {
					r.ResolvedAt = nil
				} else if r.Resolved == nil || !*r.Resolved {
					now := time.Now()
					r.ResolvedAt = &now
				}
				r.Stars = x.Stars
				r.Resolved = x.Resolved
				if x.Stars > 0 && x.Stars <= s.Rules.LowStars {
					s.review(t, r.ID, "用户低星")
				}
				if x.Resolved != nil && !*x.Resolved {
					s.review(t, r.ID, "未解决")
				}
				return view(t), nil
			}
			return bad("回复不存在")
		}
		return view(t), nil
	case "/ops/knowledge":
		if x.Doc.Intent == "" {
			x.Doc.Intent = "custom." + uid()[:8]
		}
		return ok, s.edit(x)
	case "/ops/rules":
		if !x.Rules.valid() {
			return bad("请检查四项权重、门槛及低星范围")
		}
		if x.Version != s.Rules.Version {
			return bad("规则有更新，请刷新后重试")
		}
		x.Rules.Version++
		s.RuleHistory = append(s.RuleHistory, s.Rules)
		s.Rules = x.Rules
		return ok, nil
	case "/ops/reply":
		t := s.turn(x.TurnID, "")
		if t == nil {
			return bad("未找到咨询")
		}
		txt := strings.TrimSpace(x.Answer)
		if txt == "" || utf8.RuneCountInString(txt) > 1500 {
			return bad("请输入 1 到 1500 字的回复")
		}
		score := s.Rules.evaluate(txt, true, true, true)
		if score.Blocked {
			return bad("未通过质检，" + strings.Join(score.Reasons, "、"))
		}
		t.Replies = append(t.Replies, Reply{ID: uid(), Author: "human", Answer: txt, Created: time.Now(), Score: score})
		if t.Handoff && t.AgentAt == nil {
			now := time.Now()
			t.AgentAt = &now
		}
		t.Handoff = false
		return ok, nil
	case "/ops/review":
		for i := range s.Reviews {
			v := &s.Reviews[i]
			if v.ID != x.ID {
				continue
			}
			if x.State != "claimed" && x.State != "resolved" {
				return bad("处置状态错误")
			}
			if x.State == "resolved" && strings.TrimSpace(x.Note) == "" {
				return bad("请填写处理结论")
			}
			if x.State == "resolved" && strings.Contains(v.Reason, "转人工") {
				if t := s.turn(v.TurnID, ""); t != nil && t.Handoff {
					return bad("用户正在等待，请先在问答记录中回复")
				}
			}
			v.State = x.State
			v.Note = mask(x.Note)
			return ok, nil
		}
		return bad("待办不存在")
	}
	return bad("未知操作")
}
func main() {
	dsn := os.Getenv("SUPPORT_DATABASE_URL")
	file := os.Getenv("SUPPORT_FILE")
	pass := os.Getenv("SUPPORT_ADMIN_PASSWORD")
	demo := os.Getenv("SUPPORT_DEMO") == "1" && pass == ""
	if !demo && len(pass) < 12 {
		log.Fatal("请设置至少 12 字节的 SUPPORT_ADMIN_PASSWORD，或显式启用本机 SUPPORT_DEMO=1")
	}
	cfg, err := config(demo, dsn)
	if err != nil {
		log.Fatal(err)
	}
	startup, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	db, err := store.Open(startup, dsn, file)
	if err != nil {
		log.Fatal("无法连接存储，请检查 PostgreSQL 和环境变量配置")
	}
	defer db.Close()
	a := &app{cfg: cfg, db: db, engine: search.New(), token: cfg.secret, pass: pass, demo: demo, storage: "PostgreSQL"}
	if dsn == "" {
		a.storage = "JSON"
	}
	if b, _, err := db.Load(startup); err != nil {
		log.Fatal("读取失败")
	} else if len(b) == 0 {
		b, _ = json.Marshal(initial())
		if _, err = db.Save(startup, b, 0); err != nil && !errors.Is(err, store.ErrConflict) {
			log.Fatal(err)
		}
	}
	cancel()
	srv := &http.Server{Addr: cfg.addr, Handler: a.handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second}
	log.Printf("云答客服 http://%s | %s | %s | 本机演示=%t", srv.Addr, a.storage, a.engine.Mode(), demo)
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	errs := make(chan error, 1)
	go func() { errs <- srv.ListenAndServe() }()
	select {
	case err := <-errs:
		if !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	case <-ctx.Done():
		cfg.draining.Store(true)
		if a.external() {
			time.Sleep(5 * time.Second)
		}
		end, done := context.WithTimeout(context.Background(), 28*time.Second)
		defer done()
		if e := srv.Shutdown(end); e != nil {
			log.Printf("停止超时 %v", e)
		}
	}
}
