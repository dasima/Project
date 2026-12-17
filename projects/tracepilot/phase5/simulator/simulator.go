// Package simulator 仅向隔离的练习数据源写入合成、无用户内容的信号。
package simulator

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"tracepilot/phase1"
	"tracepilot/phase5/connectors"
)

type Window struct {
	Service string    `json:"service"`
	Case    string    `json:"case"`
	Start   time.Time `json:"window_start"`
	End     time.Time `json:"window_end"`
	TraceID string    `json:"trace_id"`
}
type Simulator struct {
	cfg     connectors.Config
	otlp    string
	gate    chan struct{}
	last    time.Time
	mu      sync.RWMutex
	samples map[string]string
}

type incident struct {
	line, span, status, version string
	ms                          int
	values                      [5]float64
}

var scenarios = map[string]incident{
	"timeout": {"provider=atlas upstream_timeout phase=first_byte elapsed_ms=8001 status=504", "atlas.chat", "DEADLINE_EXCEEDED", "v1", 8001, [5]float64{8004, 8001, 0.32, 0, 0.42}},
	"pool":    {"pool=orders pool_wait_timeout elapsed_ms=3000 status=503", "db.acquire", "DEADLINE_EXCEEDED", "v1", 3000, [5]float64{3003, 80, 0.26, 0, 1}},
	"rate":    {"provider=atlas upstream_429 upstream_status=429 status=429", "atlas.chat", "RESOURCE_EXHAUSTED", "v1", 15, [5]float64{18, 15, 0, 0.65, 0.33}},
	"release": {"version=v2 reason=handler_error status=500", "handler.v2", "ERROR", "v2", 8, [5]float64{11, 8, 0.43, 0, 0.25}},
	"empty":   {},
}

func New(ctx context.Context, cfg connectors.Config, otlp string) (*Simulator, error) {
	dir, err := filepath.Abs(cfg.GitDir)
	if err != nil || filepath.Base(dir) != "monitor-git" {
		return nil, errors.New("只允许使用独立 monitor-git 仓库")
	}
	cfg.GitDir = dir
	s := &Simulator{cfg: cfg, otlp: otlp, gate: make(chan struct{}, 1), samples: map[string]string{}}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	marker := filepath.Join(dir, ".git", "tracepilot-demo")
	if len(entries) == 0 {
		if err = s.git(ctx, time.Now(), "init", "-q", "--initial-branch=main"); err != nil {
			return nil, err
		}
		if err = os.WriteFile(marker, []byte("isolated-demo"), 0600); err != nil {
			return nil, err
		}
	}
	if b, err := os.ReadFile(marker); err != nil || string(b) != "isolated-demo" {
		return nil, errors.New("拒绝写入未标记为演示库的目录")
	}
	return s, nil
}

func (s *Simulator) git(ctx context.Context, at time.Time, args ...string) error {
	dir := s.cfg.GitDir
	cmd := exec.CommandContext(ctx, "git", append([]string{"-c", "safe.directory=" + filepath.ToSlash(dir), "-c", "core.hooksPath=" + os.DevNull, "-C", dir}, args...)...)
	date := at.Format(time.RFC3339)
	cmd.Env = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=" + os.DevNull, "GIT_AUTHOR_NAME=TracePilot", "GIT_AUTHOR_EMAIL=simulator@example.invalid", "GIT_COMMITTER_NAME=TracePilot", "GIT_COMMITTER_EMAIL=simulator@example.invalid", "GIT_AUTHOR_DATE=" + date, "GIT_COMMITTER_DATE=" + date}
	for _, k := range []string{"SystemRoot", "WINDIR", "PATH", "TEMP", "TMP"} {
		if val := os.Getenv(k); val != "" {
			cmd.Env = append(cmd.Env, k+"="+val)
		}
	}
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("Git 演示仓库写入失败 %w", err)
	}
	return nil
}

func (s *Simulator) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok\n")) })
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		s.mu.RLock()
		defer s.mu.RUnlock()
		for _, name := range []string{"gateway", "billing"} {
			io.WriteString(w, s.samples[name])
		}
	})
	mux.HandleFunc("POST /simulate", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Service string `json:"service"`
			Case    string `json:"case"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512))
		dec.DisallowUnknownFields()
		if r.Header.Get("Origin") != "" || !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") || dec.Decode(&in) != nil || dec.Decode(new(any)) != io.EOF {
			http.Error(w, "invalid request", 400)
			return
		}
		if _, ok := scenarios[in.Case]; !ok || (in.Service != "gateway" && in.Service != "billing") {
			http.Error(w, "invalid scenario", 400)
			return
		}
		select {
		case s.gate <- struct{}{}:
			defer func() { <-s.gate }()
		default:
			http.Error(w, "simulation in progress", 409)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 9*time.Second)
		defer cancel()
		window, err := s.simulate(ctx, in.Service, in.Case)
		if err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(window)
	})
	return mux
}

func (s *Simulator) simulate(ctx context.Context, service, which string) (Window, error) {
	// 采样按请求开始时间分桶，保留 10 秒给超时跨度。相邻演练不用同一秒。
	at := time.Now().UTC().Add(-10 * time.Second).Truncate(time.Second)
	if !at.After(s.last) {
		at = s.last.Add(time.Second)
		select {
		case <-ctx.Done():
			return Window{}, ctx.Err()
		case <-time.After(time.Until(at.Add(10 * time.Second))):
		}
	}
	s.last = at
	win := Window{Service: service, Case: which, Start: at, End: at.Add(time.Second)}
	if which == "empty" {
		return win, nil
	}
	var token [16]byte
	if _, err := rand.Read(token[:]); err != nil {
		return win, err
	}
	token[0] |= 0x80
	win.TraceID = hex.EncodeToString(token[:])
	x := scenarios[which]
	if which == "release" {
		if err := s.git(ctx, at, "commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "tracepilot "+service+" deployment v2"); err != nil {
			return win, errors.New("Git 写入失败")
		}
	}
	if err := post(ctx, s.otlp+"/v1/traces", traceBody(win, x)); err != nil {
		return win, fmt.Errorf("Jaeger OTLP %w", err)
	}
	entry := "trace=" + win.TraceID + " level=error " + x.line
	streams := []dict{{"stream": dict{"service": service, "job": "tracepilot"}, "values": [][]string{{nano(at), entry}}}}
	if err := post(ctx, s.cfg.Loki+"/loki/api/v1/push", dict{"streams": streams}); err != nil {
		return win, fmt.Errorf("Loki %w", err)
	}
	var b strings.Builder
	for i, name := range []string{"request_p99_ms", "first_byte_p99_ms", "http_5xx_ratio", "upstream_429_ratio", "db_pool_usage_ratio"} {
		fmt.Fprintf(&b, "tracepilot_%s{service=%q,version=%q,instance=%q,provider=\"atlas\"} %g %d\n", name, service, x.version, service+"-01", x.values[i], at.UnixMilli())
	}
	s.mu.Lock()
	s.samples[service] = b.String()
	s.mu.Unlock()
	// 确认实际数据源已可读。不给前端返回尚未采集或仅缓存在模拟器中的数据。
	scope := connectors.Scope{Start: win.Start, End: win.End, Service: service, Selected: win.TraceID}
	for _, check := range []phase1.Function{
		{Name: "get_trace", Arguments: fmt.Sprintf(`{"trace_id":"%s","view":"critical_path"}`, win.TraceID)},
		{Name: "search_logs", Arguments: `{"signal":"error","scope":"selected_request","limit":1}`},
		{Name: "query_metrics", Arguments: `{"metric":"request_p99_ms","group_by":"service","step_seconds":15}`},
	} {
		for {
			r, err := s.cfg.Execute(ctx, scope, phase1.ToolCall{Type: "function", Function: check})
			if err == nil && len(r.Items) > 0 && (check.Name != "get_trace" || len(r.Items) == 2) {
				break
			}
			select {
			case <-ctx.Done():
				return win, fmt.Errorf("%s 暂未查到演练记录，请检查采集服务", check.Name)
			case <-time.After(120 * time.Millisecond):
			}
		}
	}
	return win, nil
}

type dict = map[string]any

func nano(t time.Time) string { return strconv.FormatInt(t.UnixNano(), 10) }
func traceBody(w Window, x incident) dict {
	kv := func(k, v string) dict { return dict{"key": k, "value": dict{"stringValue": v}} }
	span := func(id, name, status string, start time.Time, ms int, code int) dict {
		fields := []dict{kv("tracepilot.status", status)}
		if code == 2 {
			switch w.Case {
			case "timeout":
				fields = append(fields, kv("first_byte", "false"))
			case "pool":
				fields = append(fields, kv("pool", "orders"))
			case "rate":
				fields = append(fields, kv("upstream_status", "429"))
			case "release":
				fields = append(fields, kv("version", "v2"))
			}
		}
		return dict{"traceId": w.TraceID, "spanId": id, "name": name, "kind": 1, "startTimeUnixNano": nano(start), "endTimeUnixNano": nano(start.Add(time.Duration(ms) * time.Millisecond)), "attributes": fields, "status": dict{"code": code}}
	}
	spans := []dict{span("1000000000000001", "router.select", "OK", w.Start, 3, 1), span("1000000000000002", x.span, x.status, w.Start.Add(3*time.Millisecond), x.ms, 2)}
	spans[1]["parentSpanId"] = "1000000000000001"
	return dict{"resourceSpans": []dict{{"resource": dict{"attributes": []dict{kv("service.name", w.Service)}}, "scopeSpans": []dict{{"scope": dict{"name": "tracepilot"}, "spans": spans}}}}}
}
func post(ctx context.Context, url string, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(raw))
	if err != nil {
		return errors.New("地址无效")
	}
	req.Header.Set("Content-Type", "application/json")
	cl := http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := cl.Do(req)
	if err != nil {
		return errors.New("未连接")
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d", res.StatusCode)
	}
	return nil
}
