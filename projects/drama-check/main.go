package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

//go:embed index.html
var pageTemplate string

const (
	address       = "127.0.0.1:18672"
	origin        = "http://" + address
	desktopMarker = `<meta name="desktop" content="offline">`
	libraryLimit  = 32 << 20
	idleLimit     = 10 * time.Minute
)

type record struct {
	ID        string   `json:"id"`
	Title     string   `json:"title"`
	Aliases   []string `json:"aliases"`
	Synopsis  string   `json:"synopsis"`
	Status    string   `json:"status"`
	Source    string   `json:"source"`
	CheckedAt string   `json:"checkedAt"`
	Owner     string   `json:"owner"`
	Note      string   `json:"note"`
}

type searchEntry struct {
	Query string `json:"query"`
	Mode  string `json:"mode"`
	Time  int64  `json:"time"`
	Count int    `json:"count"`
}

type library struct {
	Revision *uint64       `json:"revision"`
	Records  []record      `json:"records"`
	History  []searchEntry `json:"history"`
}

func decodeJSON(data []byte, dst any) bool {
	if !utf8.Valid(data) || !json.Valid(data) {
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	return dec.Decode(dst) == nil
}

func (s *library) valid() bool {
	if s.Revision == nil || *s.Revision > (1<<53)-1 || s.Records == nil || s.History == nil || len(s.History) > 50 {
		return false
	}
	ids := make(map[string]bool, len(s.Records))
	today := time.Now().In(time.FixedZone("CST", 8*3600)).Format(time.DateOnly)
	for _, r := range s.Records {
		if r.ID == "" || ids[r.ID] || strings.TrimSpace(r.Title) == "" || r.Aliases == nil {
			return false
		}
		ids[r.ID] = true
		if r.CheckedAt != "" {
			date, err := time.Parse(time.DateOnly, r.CheckedAt)
			if err != nil || date.Year() < 1 || r.CheckedAt > today {
				return false
			}
		}
		switch r.Status {
		case "protected", "unprotected":
			if r.CheckedAt == "" || strings.TrimSpace(r.Source) == "" {
				return false
			}
		case "unknown":
		default:
			return false
		}
	}
	for _, h := range s.History {
		if h.Mode != "title" && h.Mode != "synopsis" && h.Mode != "batch" {
			return false
		}
		if h.Time < 0 || h.Count < 0 || strings.TrimSpace(h.Query) == "" {
			return false
		}
	}
	return true
}

func loadLibrary(name string) (library, error) {
	f, err := os.Open(name)
	if errors.Is(err, os.ErrNotExist) {
		return library{Revision: new(uint64), Records: []record{}, History: []searchEntry{}}, nil
	}
	if err != nil {
		return library{}, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, libraryLimit+1))
	var state library
	if err != nil || len(data) > libraryLimit || !decodeJSON(data, &state) || !state.valid() {
		return library{}, errors.New("本地剧库无法读取")
	}
	return state, nil
}

// Write and flush a complete file on the same volume before replacing the old one.
func saveLibrary(name string, data []byte) error {
	dir := filepath.Dir(name)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".library-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.Write(data); err == nil {
		err = tmp.Sync()
	}
	closeErr := tmp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(tmp.Name(), name)
}

type desktop struct {
	path, key, html, policy string
	mu                      sync.Mutex
	activity                chan struct{}
	syncing                 chan struct{}
	fetch                   func(context.Context, string) ([]map[string]any, error)
}

func newDesktop(dir string) (*desktop, error) {
	if strings.Count(pageTemplate, desktopMarker) != 1 {
		return nil, errors.New("内嵌页面不完整，请重新构建程序")
	}
	var secret [48]byte
	if _, err := rand.Read(secret[:]); err != nil {
		return nil, errors.New("无法初始化本次会话")
	}
	key := base64.RawURLEncoding.EncodeToString(secret[:32])
	nonce := base64.RawStdEncoding.EncodeToString(secret[32:])
	html := strings.Replace(pageTemplate, desktopMarker, strings.Replace(desktopMarker, "offline", key, 1), 1)
	html = strings.ReplaceAll(html, "<script>", `<script nonce="`+nonce+`">`)
	return &desktop{
		path: filepath.Join(dir, "library.json"), key: key, html: html,
		policy:   "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
		activity: make(chan struct{}, 1), syncing: make(chan struct{}, 1), fetch: fetchWeChat,
	}, nil
}

func fail(w http.ResponseWriter, code int, message string) {
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}

func readJSON(w http.ResponseWriter, r *http.Request, limit int64, dst any) bool {
	typ, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || typ != "application/json" {
		fail(w, http.StatusUnsupportedMediaType, "请使用 JSON 格式提交")
		return false
	}
	if r.ContentLength > limit {
		fail(w, http.StatusRequestEntityTooLarge, "提交的数据超出大小限制")
		return false
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if int64(len(data)) > limit {
		fail(w, http.StatusRequestEntityTooLarge, "提交的数据超出大小限制")
		return false
	}
	if err != nil || !decodeJSON(data, dst) {
		fail(w, http.StatusBadRequest, "请求数据格式不正确")
		return false
	}
	return true
}

func (d *desktop) state(w http.ResponseWriter, r *http.Request) {
	var incoming library
	if r.Method == http.MethodPut {
		if !readJSON(w, r, libraryLimit, &incoming) {
			return
		}
		if !incoming.valid() {
			fail(w, http.StatusBadRequest, "剧库格式不正确，请检查剧目、核验依据、日期及查询记录")
			return
		}
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	current, err := loadLibrary(d.path)
	if err != nil {
		fail(w, http.StatusInternalServerError, "无法读取本地剧库，已保留原文件。请检查文件权限或从备份恢复")
		return
	}
	if r.Method == http.MethodGet {
		_ = json.NewEncoder(w).Encode(current)
		return
	}
	if *current.Revision != *incoming.Revision {
		fail(w, http.StatusConflict, "剧库已在其他窗口更新，请刷新后重试")
		return
	}
	if *incoming.Revision == (1<<53)-1 {
		fail(w, http.StatusConflict, "剧库版本已达上限，请先导出备份")
		return
	}
	*incoming.Revision++
	data, err := json.Marshal(incoming)
	if err != nil || len(data) > libraryLimit {
		fail(w, http.StatusRequestEntityTooLarge, "剧库大小不能超过 32 MB，请先导出备份并精简记录")
		return
	}
	if saveLibrary(d.path, data) != nil {
		fail(w, http.StatusInternalServerError, "保存失败，请检查本地磁盘空间和写入权限")
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]uint64{"revision": *incoming.Revision})
}

func (d *desktop) wechat(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Token string `json:"token"`
	}
	if !readJSON(w, r, 8192, &body) {
		return
	}
	token := strings.TrimSpace(body.Token)
	if token == "" || len(token) > 2048 || strings.ContainsAny(token, " \r\n\t") {
		fail(w, http.StatusBadRequest, "请提供有效的微信 access_token")
		return
	}
	select {
	case d.syncing <- struct{}{}:
		defer func() { <-d.syncing }()
	default:
		fail(w, http.StatusTooManyRequests, "正在同步微信记录，请稍后重试")
		return
	}
	records, err := d.fetch(r.Context(), token)
	if err != nil {
		message := err.Error()
		if strings.Contains(message, token) {
			message = "微信同步失败，请检查调用凭证后重试"
		}
		fail(w, http.StatusBadGateway, message)
		return
	}
	if records == nil {
		records = []map[string]any{}
	}
	data, err := json.Marshal(map[string]any{"records": records})
	if err != nil || len(data) > libraryLimit {
		fail(w, http.StatusBadGateway, "微信记录过大或格式异常，请分批导入")
		return
	}
	escaped, _ := json.Marshal(token)
	if bytes.Contains(data, escaped[1:len(escaped)-1]) {
		fail(w, http.StatusBadGateway, "微信返回了可能含有调用凭证的数据，已停止同步")
		return
	}
	_, _ = w.Write(data)
}

func (d *desktop) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Content-Security-Policy", d.policy)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "same-origin")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Cross-Origin-Opener-Policy", "same-origin")
	origins := r.Header.Values("Origin")
	site := r.Header.Get("Sec-Fetch-Site")
	if r.Host != address || len(origins) > 1 || len(origins) == 1 && origins[0] != origin ||
		site != "" && site != "none" && site != "same-origin" || r.URL.RawQuery != "" {
		fail(w, http.StatusForbidden, "仅允许从本机应用页面访问")
		return
	}
	if r.URL.Path != "/" {
		keys := r.Header.Values("X-Drama-Key")
		if len(keys) != 1 || subtle.ConstantTimeCompare([]byte(keys[0]), []byte(d.key)) != 1 {
			fail(w, http.StatusForbidden, "会话已失效，请刷新页面")
			return
		}
	}
	select {
	case d.activity <- struct{}{}:
	default:
	}
	switch r.URL.Path {
	case "/":
		if r.Method == http.MethodGet || r.Method == http.MethodHead {
			h.Set("X-Drama-App", "JuChaCha")
			h.Set("Content-Type", "text/html; charset=utf-8")
			if r.Method == http.MethodGet {
				_, _ = io.WriteString(w, d.html)
			}
			return
		}
	case "/api/ping":
		if r.Method == http.MethodGet {
			_, _ = io.WriteString(w, `{"ok":true}`)
			return
		}
	case "/api/state":
		if r.Method == http.MethodGet || r.Method == http.MethodPut {
			d.state(w, r)
			return
		}
	case "/api/wechat":
		if r.Method == http.MethodPost {
			d.wechat(w, r)
			return
		}
	default:
		fail(w, http.StatusNotFound, "未找到此页面")
		return
	}
	fail(w, http.StatusMethodNotAllowed, "请求方式不支持")
}

func (d *desktop) serve(listener net.Listener, timeout time.Duration) error {
	server := &http.Server{Handler: d, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 45 * time.Second,
		WriteTimeout: 3 * time.Minute, IdleTimeout: time.Minute, MaxHeaderBytes: 16 << 10}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case <-d.activity:
			timer.Reset(timeout)
		case <-timer.C:
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			return server.Shutdown(ctx)
		case err := <-done:
			return err
		}
	}
}

func alreadyRunning() bool {
	client := http.Client{Transport: &http.Transport{DisableKeepAlives: true}, Timeout: 2 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Head(origin + "/")
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode == http.StatusOK && resp.Header.Get("X-Drama-App") == "JuChaCha"
}

func run(dir string, noOpen bool) error {
	if dir == "" {
		base, err := os.UserCacheDir()
		if err != nil {
			return errors.New("无法找到用户本地数据目录")
		}
		dir = filepath.Join(base, "JuChaCha")
	}
	d, err := newDesktop(dir)
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp4", address)
	if err != nil {
		if !alreadyRunning() {
			return errors.New("无法启动本机服务，请检查端口 18672 是否已被其他程序占用")
		}
		if !noOpen {
			return openBrowser(origin + "/")
		}
		return nil
	}
	if !noOpen {
		go func() {
			if err := openBrowser(origin + "/"); err != nil {
				showError(err.Error())
			}
		}()
	}
	return d.serve(listener, idleLimit)
}

func main() {
	dir := flag.String("data-dir", "", "本地数据目录")
	noOpen := flag.Bool("no-open", false, "不自动打开浏览器")
	flag.Parse()
	if err := run(*dir, *noOpen); err != nil {
		if *noOpen {
			fmt.Fprintln(os.Stderr, err)
		} else {
			showError(err.Error())
		}
		os.Exit(1)
	}
}
