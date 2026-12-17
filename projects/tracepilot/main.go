package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

//go:embed web/* cases.json
var files embed.FS

func examples() []Example {
	b, err := files.ReadFile("cases.json")
	if err != nil {
		panic(err)
	}
	var e []Example
	if err = json.Unmarshal(b, &e); err != nil {
		panic(err)
	}
	return e
}

type request struct {
	Incident
	Mode      string `json:"mode"`
	CaseID    string `json:"case_id"`
	RequestID string `json:"request_id"`
}
type entry struct {
	digest [32]byte
	done   chan struct{}
	status int
	value  any
	until  time.Time
}
type server struct {
	model     Planner
	name, dir string
	cases     []Example
	mu        sync.Mutex
	pending   map[string]*entry
	slots     chan struct{}
}

func newServer(dir, name string, model Planner) *server {
	return &server{model: model, name: name, dir: dir, cases: examples(), pending: make(map[string]*entry), slots: make(chan struct{}, 4)}
}
func send(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}

type failure struct {
	Error string `json:"error"`
}

func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mt != "application/json" {
		send(w, 415, failure{"请使用 JSON 请求"})
		return false
	}
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 100000))
	d.DisallowUnknownFields()
	if d.Decode(v) != nil || d.Decode(&struct{}{}) != io.EOF {
		send(w, 400, failure{"请求格式有误或内容过长"})
		return false
	}
	return true
}

var validKey = regexp.MustCompile(`^[a-zA-Z0-9_-]{8,80}$`)
var validID = regexp.MustCompile(`^[0-9a-f]{32}$`)

func (s *server) run(w http.ResponseWriter, r *http.Request) {
	var q request
	if !decode(w, r, &q) {
		return
	}
	if !validKey.MatchString(q.RequestID) {
		send(w, 400, failure{"请求编号格式有误"})
		return
	}
	if err := q.Incident.validate(); err != nil {
		send(w, 400, failure{err.Error()})
		return
	}
	var p Planner = baseline{}
	switch q.Mode {
	case "baseline":
	case "model":
		if s.model == nil {
			send(w, 400, failure{"未配置模型服务"})
			return
		}
		p = s.model
	default:
		send(w, 400, failure{"未知运行模式"})
		return
	}
	payload, _ := json.Marshal(q)
	hash := sha256.Sum256(payload)
	s.mu.Lock()
	now := time.Now()
	for k, e := range s.pending {
		if now.After(e.until) {
			delete(s.pending, k)
		}
	}
	if old := s.pending[q.RequestID]; old != nil {
		s.mu.Unlock()
		if hash != old.digest {
			send(w, 409, failure{"同一个请求编号对应了不同输入"})
			return
		}
		select {
		case <-old.done:
			send(w, old.status, old.value)
		case <-r.Context().Done():
		}
		return
	}
	if len(s.pending) >= 256 {
		s.mu.Unlock()
		send(w, 429, failure{"短时间请求过多，请稍后再试"})
		return
	}
	select {
	case s.slots <- struct{}{}:
	default:
		s.mu.Unlock()
		send(w, 429, failure{"排查任务已满，请稍后重试"})
		return
	}
	e := &entry{digest: hash, done: make(chan struct{}), until: now.Add(5 * time.Minute)}
	s.pending[q.RequestID] = e
	time.AfterFunc(5*time.Minute, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.pending[q.RequestID] == e {
			delete(s.pending, q.RequestID)
		}
	})
	s.mu.Unlock()
	defer func() { <-s.slots }()
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	report, err := investigate(ctx, p, q.Incident)
	if err != nil {
		e.status = 502
		if errors.Is(err, context.DeadlineExceeded) {
			e.status = 504
		}
		e.value = failure{err.Error()}
	} else {
		report.ID = hex.EncodeToString(randomBytes())
		report.Mode = q.Mode
		kind := "custom"
		for _, sample := range s.cases {
			if sample.Incident == q.Incident {
				kind = sample.ID
				break
			}
		}
		record := usage{ID: report.ID, At: now.UTC(), Mode: q.Mode, Case: kind, Insufficient: report.Insufficient, Steps: report.Steps, Elapsed: report.ElapsedMS, Tokens: report.Tokens}
		if err := s.save(record); err != nil {
			e.status = 500
			e.value = failure{"无法写入本机试用记录，请检查数据目录权限"}
		} else {
			e.status = 200
			e.value = report
		}
	}
	close(e.done)
	send(w, e.status, e.value)
}
func randomBytes() []byte { v := make([]byte, 16); rand.Read(v); return v }

type usage struct {
	ID           string    `json:"id"`
	At           time.Time `json:"at"`
	Mode         string    `json:"mode"`
	Case         string    `json:"case_id"`
	Insufficient bool      `json:"insufficient"`
	Steps        []Step    `json:"steps"`
	Elapsed      int64     `json:"elapsed_ms"`
	Tokens       int       `json:"tokens"`
	Rating       string    `json:"rating,omitempty"`
}

func (s *server) save(u usage) error {
	if err := os.MkdirAll(s.dir, 0700); err != nil {
		return err
	}
	b, err := json.Marshal(u)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(s.dir, "record-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, err = tmp.Write(b)
	closeErr := tmp.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(tmp.Name(), filepath.Join(s.dir, u.ID+".json"))
}
func (s *server) feedback(w http.ResponseWriter, r *http.Request) {
	var v struct {
		ID     string `json:"id"`
		Rating string `json:"rating"`
	}
	if !decode(w, r, &v) {
		return
	}
	if !validID.MatchString(v.ID) || (v.Rating != "useful" && v.Rating != "unhelpful" && v.Rating != "misleading") {
		send(w, 400, failure{"无效的反馈"})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	b, err := os.ReadFile(filepath.Join(s.dir, v.ID+".json"))
	var u usage
	if err != nil || json.Unmarshal(b, &u) != nil || u.ID != v.ID {
		send(w, 404, failure{"没有找到本机记录"})
		return
	}
	u.Rating = v.Rating
	if err = s.save(u); err != nil {
		send(w, 500, failure{"保存失败"})
		return
	}
	send(w, 200, map[string]bool{"ok": true})
}
func (s *server) handler(addr string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/config", func(w http.ResponseWriter, r *http.Request) {
		send(w, 200, map[string]any{"model_enabled": s.model != nil, "model": s.name, "cases": s.cases})
	})
	mux.HandleFunc("POST /api/investigate", s.run)
	mux.HandleFunc("POST /api/feedback", s.feedback)
	sub, _ := fs.Sub(files, "web")
	mux.Handle("GET /", http.FileServer(http.FS(sub)))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; img-src 'self' data:")
		if r.Host != addr || (r.Header.Get("Origin") != "" && r.Header.Get("Origin") != "http://"+addr) {
			send(w, 403, failure{"仅允许本机同源请求"})
			return
		}
		mux.ServeHTTP(w, r)
	})
}
func main() {
	port := flag.Int("port", 8927, "loopback HTTP port")
	dir := flag.String("data", "runtime", "local metadata directory")
	eval := flag.String("eval", "", "baseline or model (can incur fees)")
	stats := flag.Bool("stats", false, "show local usage and ratings")
	flag.Parse()
	if *stats {
		if err := showStats(*dir, os.Stdout); err != nil {
			log.Fatal(err)
		}
		return
	}
	var model Planner
	name := strings.TrimSpace(os.Getenv("TRACEPILOT_MODEL"))
	endpoint := strings.TrimSpace(os.Getenv("TRACEPILOT_ENDPOINT"))
	if (endpoint != "" || name != "") && *eval != "baseline" {
		var err error
		model, err = NewModelPlanner(endpoint, name, os.Getenv("TRACEPILOT_KEY"))
		if err != nil {
			log.Fatal(err)
		}
	}
	if *eval != "" {
		var p Planner = baseline{}
		if *eval == "model" && model != nil {
			p = model
		} else if *eval != "baseline" {
			log.Fatal("请指定 -eval baseline 或配置模型后使用 -eval model")
		}
		if err := runEval(p, examples(), os.Stdout); err != nil {
			log.Fatal(err)
		}
		return
	}
	addr := fmt.Sprintf("127.0.0.1:%d", *port)
	app := newServer(*dir, name, model)
	srv := http.Server{Addr: addr, Handler: app.handler(addr), ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 70 * time.Second, IdleTimeout: 30 * time.Second}
	log.Printf("循迹 TracePilot   http://%s/    Ctrl+C 停止", addr)
	log.Fatal(srv.ListenAndServe())
}
