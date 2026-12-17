package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

type runtimeConfig struct {
	addr, host, origin, secret, proofDir string
	draining                             atomic.Bool
}

func config(demo bool, dsn string) (*runtimeConfig, error) {
	c := &runtimeConfig{addr: os.Getenv("SUPPORT_ADDR"), origin: strings.TrimSuffix(os.Getenv("SUPPORT_PUBLIC_ORIGIN"), "/"), secret: os.Getenv("SUPPORT_SESSION_SECRET"), proofDir: "/etc/support-hub/wechat"}
	if c.addr == "" {
		port := os.Getenv("SUPPORT_PORT")
		if port == "" {
			port = "18361"
		}
		c.addr = net.JoinHostPort("127.0.0.1", port)
	}
	host, port, err := net.SplitHostPort(c.addr)
	n, conv := strconv.Atoi(port)
	if err != nil || conv != nil || n < 1 || n > 65535 {
		return nil, errors.New("SUPPORT_ADDR 需要有效的监听地址和端口")
	}
	if !net.ParseIP(host).IsLoopback() || c.origin != "" {
		if demo || os.Getenv("SUPPORT_DEMO") == "1" || dsn == "" || len(c.secret) < 32 {
			return nil, errors.New("非本机部署需要 PostgreSQL、至少 32 字节的会话密钥并关闭演示模式")
		}
		u, err := url.Parse(c.origin)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || c.origin != "https://"+u.Host {
			return nil, errors.New("SUPPORT_PUBLIC_ORIGIN 必须为精确的 HTTPS 站点，不能含路径或参数")
		}
		c.host = u.Host
	}
	if c.secret == "" {
		c.secret = uid()
	}
	return c, nil
}
func (a *app) external() bool { return a.cfg != nil && a.cfg.host != "" }
func (a *app) allowed(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if a.external() {
		return strings.EqualFold(r.Host, a.cfg.host) && (origin == "" || strings.EqualFold(origin, a.cfg.origin))
	}
	host, _, err := net.SplitHostPort(r.Host)
	if err != nil {
		host = r.Host
	}
	if host != "localhost" && host != "127.0.0.1" && host != "::1" {
		return false
	}
	return origin == "" || origin == "http://"+r.Host || origin == "https://"+r.Host
}
func (a *app) sign(purpose, value string) string {
	mac := hmac.New(sha256.New, []byte(a.token))
	mac.Write([]byte(purpose + "|" + value))
	return hex.EncodeToString(mac.Sum(nil))
}
func (a *app) issue(sid string, t time.Time) string {
	exp := strconv.FormatInt(t.Add(8*time.Hour).Unix(), 10)
	return exp + "." + a.sign("ops", sid+"|"+exp+"|"+digest(a.pass))
}
func (a *app) verify(v, sid string, t time.Time) bool {
	exp, sig, found := strings.Cut(v, ".")
	when, err := strconv.ParseInt(exp, 10, 64)
	return found && err == nil && when > t.Unix() && a.pass != "" && hmac.Equal([]byte(sig), []byte(a.sign("ops", sid+"|"+exp+"|"+digest(a.pass))))
}
func (a *app) browserSession(w http.ResponseWriter, r *http.Request) string {
	raw := cookie(r, "cloud_session")
	if a.external() {
		val, sig, ok := strings.Cut(raw, ".")
		if !ok || len(val) != 32 || !hmac.Equal([]byte(sig), []byte(a.sign("user", val))) {
			val = uid()
			a.set(w, r, "cloud_session", val+"."+a.sign("user", val), 30*86400)
		}
		raw = val
	} else if len(raw) != 32 {
		raw = uid()
		a.set(w, r, "cloud_session", raw, 30*86400)
	}
	return digest(raw)
}

var proofName = regexp.MustCompile(`^/[a-zA-Z0-9_-]{1,128}\.txt$`)

func (a *app) handler() http.Handler {
	web, _ := fs.Sub(assets, "dist")
	static := http.FileServer(http.FS(web))
	mux := http.NewServeMux()
	mux.HandleFunc("GET /livez", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 1500*time.Millisecond)
		defer cancel()
		if a.cfg.draining.Load() || a.db == nil || a.db.Ready(ctx) != nil {
			w.WriteHeader(503)
			return
		}
		w.WriteHeader(200)
	})
	mux.HandleFunc("/api/", a.api)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if !a.allowed(r) {
			http.Error(w, "站点不匹配", 403)
			return
		}
		if proofName.MatchString(r.URL.Path) {
			b, err := os.ReadFile(filepath.Join(a.cfg.proofDir, r.URL.Path[1:]))
			if err != nil || len(b) > 65536 {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Write(b)
			return
		}
		if r.URL.Path == "/" || r.URL.Path == "/index.html" {
			w.Header().Set("Cache-Control", "no-cache")
		}
		if r.URL.Path == "/assets/" {
			http.NotFound(w, r)
			return
		}
		static.ServeHTTP(w, r)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
		mux.ServeHTTP(w, r)
	})
}
