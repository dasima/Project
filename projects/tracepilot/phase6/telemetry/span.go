package telemetry

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	exports   [3]atomic.Uint64
	inFlight  = make(chan struct{}, 16)
	validID   = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
	validName = regexp.MustCompile(`^[A-Za-z0-9_./:-]{1,96}$`)
	client    = &http.Client{Timeout: 1500 * time.Millisecond,
		Transport:     &http.Transport{MaxIdleConnsPerHost: 4, IdleConnTimeout: 30 * time.Second},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
)

// 仅向本机 OTLP HTTP 接收器导出。不会采用代理或跟随重定向。
func endpoint(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "http" || u.User != nil || strings.ContainsAny(raw, "?#") || u.Port() == "" {
		return ""
	}
	addr, _ := netip.ParseAddr(u.Hostname())
	if !addr.IsLoopback() && !strings.EqualFold(u.Hostname(), "localhost") {
		return ""
	}
	switch u.Path {
	case "", "/":
		u.Path = "/v1/traces"
	case "/v1/traces":
	default:
		return ""
	}
	return u.String()
}

// Span 用同一任务的 UUID 作为稳定 Trace ID，每次步骤调用分配新的 Span ID。
// 只记录固定操作名与成功/失败，不将模型提示、凭据或错误正文发给 Jaeger。
// 结束函数幂等且异步，导出拥塞时计数后丢弃，不延长 Worker 的数据库事务。
func Span(ctx context.Context, runID, name string) func(error) {
	raw := os.Getenv("TP_OTLP_ENDPOINT")
	if raw == "" {
		return func(error) {}
	}
	dest := endpoint(raw)
	if dest == "" {
		return func(error) { exports[1].Add(1) }
	}
	if !validName.MatchString(name) {
		name = "agent.execute"
	}
	traceID := strings.ReplaceAll(runID, "-", "")
	if !validID.MatchString(runID) || strings.Trim(traceID, "0") == "" {
		digest := sha256.Sum256([]byte(runID))
		traceID = hex.EncodeToString(digest[:16])
		runID = traceID
	}
	var spanID [8]byte
	if _, err := rand.Read(spanID[:]); err != nil {
		return func(error) { exports[1].Add(1) }
	}
	start := time.Now()
	var once sync.Once
	return func(err error) {
		once.Do(func() {
			end := time.Now()
			code := 1 // OTLP STATUS_CODE_OK
			if err != nil {
				code = 2
			}
			select {
			case inFlight <- struct{}{}:
			default:
				exports[2].Add(1)
				return
			}
			go func() {
				defer func() { <-inFlight }()
				type object = map[string]any
				attrs := func(key, value string) []object { return []object{{"key": key, "value": object{"stringValue": value}}} }
				span := object{"name": name, "kind": 1, "traceId": traceID, "spanId": hex.EncodeToString(spanID[:]),
					"startTimeUnixNano": strconv.FormatInt(start.UnixNano(), 10), "endTimeUnixNano": strconv.FormatInt(end.UnixNano(), 10),
					"attributes": attrs("run.id", runID), "status": object{"code": code}}
				payload := object{"resourceSpans": []object{{
					"resource":   object{"attributes": attrs("service.name", "tracepilot-team")},
					"scopeSpans": []object{{"scope": object{"name": "tracepilot/phase6"}, "spans": []object{span}}},
				}}}
				data, _ := json.Marshal(payload)
				// 主请求取消也应该留下失败轨迹，另设短时限回收网络资源。
				exportCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 1500*time.Millisecond)
				defer cancel()
				req, e := http.NewRequestWithContext(exportCtx, http.MethodPost, dest, bytes.NewReader(data))
				if e != nil {
					exports[1].Add(1)
					return
				}
				req.Header.Set("Content-Type", "application/json")
				res, e := client.Do(req)
				if e != nil {
					exports[1].Add(1)
					return
				}
				defer res.Body.Close()
				_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
				if res.StatusCode >= 200 && res.StatusCode < 300 {
					exports[0].Add(1)
				} else {
					exports[1].Add(1)
				}
			}()
		})
	}
}
