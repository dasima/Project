package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net"
	"net/http"
	"path"
	"regexp"
	"strings"
	"sync"
	"time"

	qrcode "github.com/skip2/go-qrcode"
)

//go:embed public
var web embed.FS

var (
	productPage = regexp.MustCompile(`^/p/[a-z0-9-]+$`)
	assetPath   = regexp.MustCompile(`^/(?:media/[a-z0-9-]+\.(?:webp|webm|mp4)|[a-z-]+\.(?:js|css|svg|webmanifest))$`)
	uploadPath  = regexp.MustCompile(`^/media/upload-[a-f0-9]{24}\.webp$`)
	orderID     = regexp.MustCompile(`^[A-Z0-9]+$`)
	visitorID   = regexp.MustCompile(`^[0-9a-f]{32}$`)
)

type loginAttempt struct {
	count int
	until time.Time
}

type app struct {
	store        *store
	operatorHash string
	publicURL    string
	demoPayment  bool
	mu           sync.Mutex
	attempts     map[string]loginAttempt
}

func (a *app) canLogin(address string) bool {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		host = address
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	for key, attempt := range a.attempts {
		if !attempt.until.After(now) {
			delete(a.attempts, key)
		}
	}
	attempt := a.attempts[host]
	if attempt.count >= 18 {
		return false
	}
	if attempt.count == 0 {
		attempt.until = now.Add(time.Minute)
	}
	attempt.count++
	a.attempts[host] = attempt
	return true
}

func (a *app) origin(r *http.Request) string {
	if a.publicURL != "" {
		return a.publicURL
	}
	if r.TLS != nil {
		return "https://" + r.Host
	}
	return "http://" + r.Host
}

func writeJSON(w http.ResponseWriter, status int, result any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(result); err != nil {
		log.Printf("write response: %v", err)
	}
}

func respond(w http.ResponseWriter, status int, result any, err error) {
	if err == nil {
		writeJSON(w, status, result)
		return
	}
	var problem *apiError
	if errors.As(err, &problem) {
		writeJSON(w, problem.status, map[string]string{"error": problem.message})
		return
	}
	if !errors.Is(err, context.Canceled) {
		log.Printf("request failed: %v", err)
	}
	writeJSON(w, 500, map[string]string{"error": "服务暂不可用，请稍后重试"})
}

func decode[T any](w http.ResponseWriter, r *http.Request, limit int64) (T, error) {
	var result T
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	var oversized *http.MaxBytesError
	if errors.As(err, &oversized) {
		return result, invalid(413, "提交的数据过大")
	}
	if err != nil {
		return result, invalid(400, "无效的 JSON 对象")
	}
	data = bytes.TrimSpace(data)
	if len(data) == 0 {
		return result, nil
	}
	if data[0] != '{' || json.Unmarshal(data, &result) != nil {
		return result, invalid(400, "无效的 JSON 对象")
	}
	return result, nil
}

type request struct {
	w      http.ResponseWriter
	r      *http.Request
	actor  actor
	origin string
	token  string
	key    string
}

type endpoint func(request) (int, any, error)

func (a *app) api(auth bool, handler endpoint) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		call := request{w: w, r: r, origin: a.origin(r), key: "qx_member"}
		if r.Method == http.MethodPost {
			if origin := r.Header.Get("Origin"); origin != "" && origin != call.origin {
				respond(w, 0, nil, invalid(403, "请求来源无效"))
				return
			}
			format, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || format != "application/json" {
				respond(w, 0, nil, invalid(415, "请使用 JSON 格式"))
				return
			}
		}
		operator := strings.HasPrefix(r.URL.Path, "/api/admin/")
		if operator {
			call.key = "qx_operator"
		}
		if cookie, err := r.Cookie(call.key); err == nil {
			call.token = cookie.Value
			call.actor, err = a.store.session(r.Context(), call.token)
			if err != nil {
				respond(w, 0, nil, err)
				return
			}
		}
		if auth && operator && !call.actor.Operator {
			respond(w, 0, nil, invalid(401, "请先登录运营后台"))
			return
		}
		if auth && !operator && call.actor.Member == nil {
			respond(w, 0, nil, invalid(401, "请先登录会员"))
			return
		}
		status, result, err := handler(call)
		respond(w, status, result, err)
	}
}

var ok = map[string]bool{"ok": true}

func (r request) cookie(name, value string, age int) {
	http.SetCookie(r.w, &http.Cookie{Name: name, Value: value, Path: "/", MaxAge: age,
		HttpOnly: true, Secure: strings.HasPrefix(r.origin, "https://"), SameSite: http.SameSiteLaxMode})
}

func (a *app) login(signup, operator bool) endpoint {
	return func(r request) (int, any, error) {
		if !a.canLogin(r.r.RemoteAddr) {
			return 0, nil, invalid(429, "尝试次数过多，请稍后重试")
		}
		input, err := decode[credentials](r.w, r.r, 32768)
		if err != nil {
			return 0, nil, err
		}
		var token string
		if operator {
			if utf16Length(input.Password) > 150 || subtle.ConstantTimeCompare([]byte(hash([]byte(input.Password))), []byte(a.operatorHash)) != 1 {
				return 0, nil, invalid(401, "运营口令不正确")
			}
			token, err = a.store.issue(r.r.Context(), nil, true, r.token)
		} else {
			token, err = a.store.authenticate(r.r.Context(), input, signup, r.token)
		}
		if err == nil {
			r.cookie(r.key, token, int(sessionAge/time.Second))
		}
		return 200, ok, err
	}
}

func (a *app) logout(r request) (int, any, error) {
	err := a.store.logout(r.r.Context(), r.token)
	if err == nil {
		r.cookie(r.key, "", -1)
	}
	return 200, ok, err
}

func (a *app) storefront(r request) (int, any, error) {
	view, err := a.store.front(r.r.Context())
	return 200, struct {
		storefront
		DemoPayment bool `json:"demoPayment"`
	}{view, a.demoPayment}, err
}

func (a *app) visit(r request) (int, any, error) {
	input, err := decode[struct{ Store string }](r.w, r.r, 32768)
	if err != nil {
		return 0, nil, err
	}
	visitor := ""
	if cookie, err := r.r.Cookie("qx_visitor"); err == nil {
		visitor = cookie.Value
	}
	if !visitorID.MatchString(visitor) {
		visitor = randomID(16)
	}
	err = a.store.visit(r.r.Context(), visitor, input.Store)
	if err == nil {
		r.cookie("qx_visitor", visitor, int(sessionAge/time.Second))
	}
	return 200, ok, err
}

func (a *app) quote(r request) (int, any, error) {
	input, err := decode[checkout](r.w, r.r, 32768)
	if err != nil {
		return 0, nil, err
	}
	value, err := a.store.quote(r.r.Context(), r.actor.Member, input)
	return 200, value, err
}

func (a *app) placeOrder(r request) (int, any, error) {
	input, err := decode[checkoutInput](r.w, r.r, 32768)
	if err != nil {
		return 0, nil, err
	}
	value, err := a.store.placeOrder(r.r.Context(), *r.actor.Member, input)
	return 201, value, err
}

func (a *app) transition(r request) (int, any, error) {
	action, id := r.r.PathValue("action"), r.r.PathValue("id")
	if _, match := transitions[action]; !match || !orderID.MatchString(id) {
		return 0, nil, invalid(404, "找不到接口")
	}
	if action == "pay" && !a.demoPayment {
		return 0, nil, invalid(503, "此环境未接入在线支付")
	}
	input, err := decode[struct{ Tracking string }](r.w, r.r, 32768)
	if err != nil {
		return 0, nil, err
	}
	value, err := a.store.orderAction(r.r.Context(), id, action, r.actor, input.Tracking)
	return 200, value, err
}

func update[T any](work func(context.Context, T) error, limit int64) endpoint {
	return func(r request) (int, any, error) {
		input, err := decode[T](r.w, r.r, limit)
		if err != nil {
			return 0, nil, err
		}
		return 200, ok, work(r.r.Context(), input)
	}
}

func (a *app) qr(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("store")
	if !a.store.validShowroom(id) {
		respond(w, 0, nil, invalid(404, "展厅不存在"))
		return
	}
	code, err := qrcode.NewWithForcedVersion(a.origin(r)+"/s/"+id, 5, qrcode.Low)
	if err != nil {
		respond(w, 0, nil, invalid(400, "二维码地址过长"))
		return
	}
	bitmap := code.Bitmap()
	var image strings.Builder
	size := len(bitmap)
	fmt.Fprintf(&image, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h%dv%dH0z"/><path d="`, size, size, size, size)
	for y, row := range bitmap {
		for x, dark := range row {
			if dark {
				fmt.Fprintf(&image, "M%d %dh1v1h-1z", x, y)
			}
		}
	}
	image.WriteString(`"/></svg>`)
	w.Header().Set("Content-Type", "image/svg+xml")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, "showroom.svg", time.Time{}, strings.NewReader(image.String()))
}

func (a *app) static(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Path
	switch p {
	case "/", "/shop", "/flash", "/live", "/showrooms", "/member", "/orders", "/referral", "/admin":
		p = "/index.html"
	default:
		if productPage.MatchString(p) {
			p = "/index.html"
		} else if !assetPath.MatchString(p) {
			respond(w, 0, nil, invalid(404, "找不到页面"))
			return
		}
	}
	if uploadPath.MatchString(p) {
		image, err := a.store.media(r.Context(), path.Base(p))
		if err != nil {
			respond(w, 0, nil, notFound(err, "图片不存在"))
			return
		}
		w.Header().Set("Content-Type", "image/webp")
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		http.ServeContent(w, r, p, time.Time{}, bytes.NewReader(image))
		return
	}
	file, err := web.Open("public" + p)
	if errors.Is(err, fs.ErrNotExist) {
		respond(w, 0, nil, invalid(404, "找不到页面"))
		return
	}
	if err != nil {
		respond(w, 0, nil, err)
		return
	}
	defer file.Close()
	content, ok := file.(io.ReadSeeker)
	if !ok {
		respond(w, 0, nil, fmt.Errorf("embedded asset is not seekable: %s", p))
		return
	}
	cache := "no-cache"
	if strings.HasPrefix(p, "/media/") {
		cache = "public, max-age=3600"
	}
	w.Header().Set("Cache-Control", cache)
	switch path.Ext(p) {
	case ".js":
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
	case ".webmanifest":
		w.Header().Set("Content-Type", "application/manifest+json")
	case ".mp4":
		w.Header().Set("Content-Type", "video/mp4")
	case ".webm":
		w.Header().Set("Content-Type", "video/webm")
	case ".webp":
		w.Header().Set("Content-Type", "image/webp")
	}
	http.ServeContent(w, r, p, time.Time{}, content)
}

func (a *app) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/shop", a.api(false, a.storefront))
	mux.HandleFunc("GET /api/showroom/qr", a.qr)
	mux.HandleFunc("POST /api/showroom/visit", a.api(false, a.visit))
	mux.HandleFunc("POST /api/signup", a.api(false, a.login(true, false)))
	mux.HandleFunc("POST /api/login", a.api(false, a.login(false, false)))
	mux.HandleFunc("POST /api/admin/login", a.api(false, a.login(false, true)))
	mux.HandleFunc("POST /api/logout", a.api(true, a.logout))
	mux.HandleFunc("POST /api/admin/logout", a.api(true, a.logout))
	mux.HandleFunc("GET /api/profile", a.api(false, func(r request) (int, any, error) {
		profile, err := a.store.profile(r.r.Context(), r.actor.Member)
		return 200, profile, err
	}))
	mux.HandleFunc("POST /api/quote", a.api(false, a.quote))
	mux.HandleFunc("GET /api/orders", a.api(true, func(r request) (int, any, error) {
		all, err := a.store.orders(r.r.Context(), *r.actor.Member)
		return 200, all, err
	}))
	mux.HandleFunc("POST /api/orders", a.api(true, a.placeOrder))
	mux.HandleFunc("POST /api/orders/{id}/{action}", a.api(true, a.transition))
	mux.HandleFunc("POST /api/admin/orders/{id}/{action}", a.api(true, a.transition))
	mux.HandleFunc("GET /api/admin/data", a.api(true, func(r request) (int, any, error) {
		data, err := a.store.operatorData(r.r.Context())
		return 200, data, err
	}))
	mux.HandleFunc("POST /api/payouts", a.api(true, func(r request) (int, any, error) {
		input, err := decode[struct{ Amount int64 }](r.w, r.r, 32768)
		if err != nil {
			return 0, nil, err
		}
		id, err := a.store.requestPayout(r.r.Context(), *r.actor.Member, input.Amount)
		return 201, map[string]string{"id": id}, err
	}))
	mux.HandleFunc("POST /api/admin/product", a.api(true, update(a.store.updateProduct, 260000)))
	mux.HandleFunc("POST /api/admin/flash", a.api(true, update(a.store.updateFlash, 32768)))
	mux.HandleFunc("POST /api/admin/live", a.api(true, update(a.store.updateLive, 32768)))
	mux.HandleFunc("POST /api/admin/showroom", a.api(true, update(a.store.updateShowroom, 32768)))
	mux.HandleFunc("POST /api/admin/payout", a.api(true, update(a.store.updatePayout, 32768)))
	mux.HandleFunc("GET /s/{store}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("store")
		if !a.store.validShowroom(id) {
			respond(w, 0, nil, invalid(404, "展厅不存在"))
			return
		}
		w.Header().Set("Location", "/showrooms?store="+id)
		w.WriteHeader(http.StatusFound)
	})
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		respond(w, 0, nil, invalid(404, "找不到接口"))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			respond(w, 0, nil, invalid(405, "此操作不受支持"))
			return
		}
		a.static(w, r)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' https:; connect-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'none'")
		mux.ServeHTTP(w, r)
	})
}

func (a *app) expireOrders(ctx context.Context) {
	timer := time.NewTicker(30 * time.Second)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			if err := a.store.expire(ctx); err != nil && !errors.Is(err, context.Canceled) {
				log.Printf("expire pending orders: %v", err)
			}
		}
	}
}
