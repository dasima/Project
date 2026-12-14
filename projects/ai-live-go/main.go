package main

import (
	"embed"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

//go:embed web/*
var web embed.FS

type apiError struct {
	status  int
	message string
}

func (e apiError) Error() string { return e.message }

type server struct {
	store      *store
	provider   speechProvider
	demo       bool
	maxRooms   int
	secure     bool
	sessions   map[string]session
	workers    map[string]*roomWorker
	loginSlots chan struct{}
	dummyHash  string
}

func newServer(store *store, provider speechProvider, demo bool, maxRooms int, secure bool) *server {
	return &server{
		store: store, provider: provider, demo: demo, maxRooms: maxRooms, secure: secure,
		sessions: make(map[string]session), workers: make(map[string]*roomWorker),
		loginSlots: make(chan struct{}, 2), dummyHash: hashPassword(randomID()),
	}
}

func main() {
	address := env("LIVE_ADDR", "127.0.0.1:8080")
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		log.Fatal(err)
	}
	local := host == "localhost" || (net.ParseIP(host) != nil && net.ParseIP(host).IsLoopback())
	secure := os.Getenv("LIVE_SECURE_COOKIE") == "1"
	if !local && !secure {
		log.Fatal("非回环地址需要通过 HTTPS 反向代理访问，并设置 LIVE_SECURE_COOKIE=1")
	}
	demo := os.Getenv("LIVE_DEMO") == "1"
	provider, err := configuredProvider(demo)
	if err != nil {
		log.Fatal(err)
	}
	maxRooms, err := strconv.Atoi(env("LIVE_MAX_ROOMS", "4"))
	if err != nil || maxRooms < 1 || maxRooms > 100 {
		log.Fatal("LIVE_MAX_ROOMS 必须为 1–100 的整数")
	}
	st, err := openStore(env("LIVE_DATA_DIR", "data"), env("LIVE_ADMIN_USER", "admin"), os.Getenv("LIVE_ADMIN_PASSWORD"))
	if err != nil {
		log.Fatal(err)
	}
	app := newServer(st, provider, demo, maxRooms, secure)
	httpServer := &http.Server{
		Addr: address, Handler: app.routes(), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 15 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second,
	}
	log.Printf("AI 无人直播监听 %s，演示模式=%t", address, demo)
	log.Fatal(httpServer.ListenAndServe())
}

func env(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

func (s *server) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		respond(w, 200, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("POST /api/login", s.login)
	mux.HandleFunc("POST /api/logout", s.logout)
	mux.HandleFunc("GET /api/me", s.withAccount(s.me))
	mux.HandleFunc("GET /api/accounts", s.withAccount(s.accounts))
	mux.HandleFunc("POST /api/accounts", s.withAccount(s.createAccount))
	mux.HandleFunc("PATCH /api/accounts/{id}", s.withAccount(s.changeAccount))
	mux.HandleFunc("POST /api/credits", s.withAccount(s.transfer))
	mux.HandleFunc("GET /api/ledger", s.withAccount(s.ledger))
	mux.HandleFunc("GET /api/stats", s.withAccount(s.stats))
	mux.HandleFunc("GET /api/rules", s.withAccount(s.rules))
	mux.HandleFunc("PUT /api/rules", s.withAccount(s.rules))
	mux.HandleFunc("GET /api/rooms", s.withAccount(s.rooms))
	mux.HandleFunc("POST /api/rooms", s.withAccount(s.createRoom))
	mux.HandleFunc("PATCH /api/rooms/{id}", s.withAccount(s.editRoom))
	mux.HandleFunc("POST /api/rooms/{id}/commands", s.withAccount(s.command))
	mux.HandleFunc("GET /api/rooms/{id}", s.withAccount(s.roomView))
	mux.HandleFunc("GET /api/rooms/{id}/audio/{seq}", s.withAccount(s.audio))
	files, err := fs.Sub(web, "web")
	if err != nil {
		panic(err)
	}
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFileFS(w, r, files, "index.html")
	})
	mux.HandleFunc("GET /app", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFileFS(w, r, files, "index.html")
	})
	mux.Handle("GET /assets/", http.StripPrefix("/assets/", http.FileServerFS(files)))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				origin := r.Header.Get("Origin")
				scheme := "http"
				if s.secure || r.TLS != nil {
					scheme = "https"
				}
				if r.Header.Get("Sec-Fetch-Site") == "cross-site" || (origin != "" && origin != scheme+"://"+r.Host) {
					fail(w, apiError{403, "请求来源无效"})
					return
				}
				if media := strings.TrimSpace(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0]); media != "application/json" {
					fail(w, apiError{415, "请发送 application/json"})
					return
				}
			}
		}
		mux.ServeHTTP(w, r)
	})
}

type accountHandler func(http.ResponseWriter, *http.Request, account) error

func (s *server) withAccount(handler accountHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		actor, err := s.authorize(requestToken(r))
		if err == nil {
			err = handler(w, r, actor)
		}
		if err != nil {
			fail(w, err)
		}
	}
}

func requestToken(r *http.Request) string {
	if cookie, err := r.Cookie("ai_live_session"); err == nil {
		return cookie.Value
	}
	return ""
}

func (s *server) setCookie(w http.ResponseWriter, token string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name: "ai_live_session", Value: token, Path: "/", HttpOnly: true,
		Secure: s.secure, SameSite: http.SameSiteStrictMode, MaxAge: maxAge,
	})
}

func readJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	reader := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
	reader.DisallowUnknownFields()
	if err := reader.Decode(dst); err != nil || reader.Decode(new(any)) != io.EOF {
		return apiError{400, "请求格式或字段有误"}
	}
	return nil
}

func respond(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		log.Printf("write response: %v", err)
	}
}

func fail(w http.ResponseWriter, err error) {
	var failure apiError
	if errors.As(err, &failure) {
		respond(w, failure.status, map[string]string{"error": failure.message})
		return
	}
	log.Printf("request: %v", err)
	respond(w, 500, map[string]string{"error": "服务器暂时无法完成请求"})
}

func (s *server) login(w http.ResponseWriter, r *http.Request) {
	var input struct{ Username, Password string }
	if err := readJSON(w, r, &input); err != nil {
		fail(w, err)
		return
	}
	if len(input.Password) < 12 || len(input.Password) > 128 || !validUsername(input.Username) {
		fail(w, apiError{401, "用户名或密码错误"})
		return
	}
	select {
	case s.loginSlots <- struct{}{}:
		defer func() { <-s.loginSlots }()
	default:
		fail(w, apiError{429, "登录请求过多，请稍后再试"})
		return
	}
	expected, user := s.dummyHash, storedAccount{}
	s.store.mu.Lock()
	for _, candidate := range s.store.data.Accounts {
		if strings.EqualFold(candidate.Username, input.Username) {
			expected, user = candidate.Password, candidate
			break
		}
	}
	s.store.mu.Unlock()
	matches := verifyPassword(input.Password, expected)
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	current := s.store.data.Accounts[user.ID]
	if !matches || current.ID == "" || current.Disabled || current.Password != expected {
		fail(w, apiError{401, "用户名或密码错误"})
		return
	}
	if old := requestToken(r); old != "" {
		delete(s.sessions, old)
	}
	now := time.Now()
	maxAge := 12 * time.Hour
	for token, value := range s.sessions {
		if now.After(value.Expiry) {
			delete(s.sessions, token)
		}
	}
	token := randomID()
	s.sessions[token] = session{Account: current.ID, Expiry: now.Add(maxAge)}
	s.setCookie(w, token, int(maxAge.Seconds()))
	respond(w, 200, current.account)
}

func (s *server) logout(w http.ResponseWriter, r *http.Request) {
	s.store.mu.Lock()
	delete(s.sessions, requestToken(r))
	s.store.mu.Unlock()
	s.setCookie(w, "", -1)
	w.WriteHeader(http.StatusNoContent)
}
