package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testLibrary = `{"revision":0,"records":[{"id":"demo-1","title":"测试剧","aliases":[],"status":"protected","source":"测试反馈","checkedAt":"2024-02-29"}],"history":[{"query":"剧目","mode":"title","time":1700000000000,"count":1}]}`

func testDesktop(t *testing.T) *desktop {
	t.Helper()
	d, err := newDesktop(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	d.fetch = func(context.Context, string) ([]map[string]any, error) {
		t.Error("unexpected WeChat request")
		return nil, errors.New("unexpected")
	}
	return d
}

func invoke(d *desktop, method, path, body string, modify ...func(*http.Request)) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, origin+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	req.Header.Set("Origin", origin)
	if path != "/" {
		req.Header.Set("X-Drama-Key", d.key)
	}
	for _, f := range modify {
		f(req)
	}
	res := httptest.NewRecorder()
	d.ServeHTTP(res, req)
	return res
}

func expectError(t *testing.T, res *httptest.ResponseRecorder, code int) {
	t.Helper()
	var message struct {
		Error string `json:"error"`
	}
	if res.Code != code || json.Unmarshal(res.Body.Bytes(), &message) != nil || message.Error == "" {
		t.Fatalf("expected %d and JSON error, got %d %.150s", code, res.Code, res.Body.String())
	}
}

func TestDesktopPage(t *testing.T) {
	d := testDesktop(t)
	if other := testDesktop(t); d.key == other.key || len(d.key) < 40 {
		t.Fatal("missing unique session secret")
	}
	res := invoke(d, "GET", "/", "")
	page := res.Body.String()
	if res.Code != 200 || strings.Contains(page, desktopMarker) ||
		!strings.Contains(page, `name="desktop" content="`+d.key+`"`) || strings.Count(page, `<script nonce="`) != 4 {
		t.Fatal("offline marker or scripts not correctly replaced")
	}
	policy := res.Header().Get("Content-Security-Policy")
	if !strings.Contains(policy, "frame-ancestors 'none'") || !strings.Contains(policy, "script-src 'nonce-") ||
		res.Header().Get("X-Frame-Options") != "DENY" || res.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("missing browser protections")
	}
	head := invoke(d, "HEAD", "/", "")
	if head.Code != 200 || head.Body.Len() != 0 || head.Header().Get("X-Drama-App") != "JuChaCha" {
		t.Fatal("second launch cannot identify application")
	}
}

func TestDesktopRejectsCrossSiteAndWrongKey(t *testing.T) {
	d := testDesktop(t)
	for _, mutate := range []func(*http.Request){
		func(r *http.Request) { r.Host = "other.example:18672" },
		func(r *http.Request) { r.Header.Set("Origin", "null") },
		func(r *http.Request) { r.Header.Add("Origin", "https://other.example") },
		func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") },
		func(r *http.Request) { r.Header.Del("X-Drama-Key") },
		func(r *http.Request) { r.Header.Set("X-Drama-Key", "wrong") },
	} {
		res := invoke(d, "PUT", "/api/state", testLibrary, mutate)
		expectError(t, res, 403)
		if res.Header().Get("Access-Control-Allow-Origin") != "" || strings.Contains(res.Body.String(), d.key) {
			t.Fatal("session key or cross-origin permissions exposed")
		}
	}
	expectError(t, invoke(d, "GET", "/api/ping?token=example", ""), 403)
	expectError(t, invoke(d, "POST", "/api/state", ""), 405)
	expectError(t, invoke(d, "GET", "/other", ""), 404)
	expectError(t, invoke(d, "PUT", "/api/state", testLibrary, func(r *http.Request) {
		r.Header.Set("Content-Type", "text/plain")
	}), 415)
	expectError(t, invoke(d, "PUT", "/api/state", testLibrary, func(r *http.Request) {
		r.ContentLength = libraryLimit + 1
	}), 413)
	if len(d.activity) == 0 {
		t.Fatal("valid session did not refresh activity")
	}
	if _, err := os.Stat(d.path); !os.IsNotExist(err) {
		t.Fatal("unauthorized request wrote data")
	}
}

func TestDesktopPersistsAtomicRevision(t *testing.T) {
	d := testDesktop(t)
	first := invoke(d, "GET", "/api/state", "")
	if strings.TrimSpace(first.Body.String()) != `{"revision":0,"records":[],"history":[]}` {
		t.Fatal(first.Body)
	}
	const n = 10
	statuses := make(chan int, n)
	for i := 0; i < n; i++ {
		go func() { statuses <- invoke(d, "PUT", "/api/state", testLibrary).Code }()
	}
	counts := map[int]int{}
	for i := 0; i < n; i++ {
		counts[<-statuses]++
	}
	if counts[200] != 1 || counts[409] != n-1 {
		t.Fatalf("concurrent saves: %v", counts)
	}
	next := strings.Replace(testLibrary, `"revision":0`, `"revision":1`, 1)
	res := invoke(d, "PUT", "/api/state", next)
	if res.Code != 200 || strings.TrimSpace(res.Body.String()) != `{"revision":2}` {
		t.Fatal(res.Body)
	}
	again, err := newDesktop(filepath.Dir(d.path))
	if err != nil {
		t.Fatal(err)
	}
	res = invoke(again, "GET", "/api/state", "")
	var stored library
	if !decodeJSON(res.Body.Bytes(), &stored) || !stored.valid() || *stored.Revision != 2 ||
		len(stored.Records) != 1 || stored.Records[0].Title != "测试剧" || len(stored.History) != 1 {
		t.Fatal("state not preserved after restart")
	}
	files, err := os.ReadDir(filepath.Dir(d.path))
	if err != nil || len(files) != 1 || files[0].Name() != "library.json" {
		t.Fatal("temporary files not cleaned up")
	}
}

func TestDesktopProtectsInvalidData(t *testing.T) {
	d := testDesktop(t)
	for _, invalid := range []string{
		"null", "{}", testLibrary + "{}", strings.Replace(testLibrary, "2024-02-29", "2023-02-29", 1),
		strings.Replace(testLibrary, "测试反馈", "", 1), strings.Replace(testLibrary, "protected", "yes", 1),
		strings.Replace(testLibrary, `"revision":0,`, "", 1), strings.Replace(testLibrary, "2024-02-29", "9999-01-01", 1),
		`{"revision":0,"records":[],"history":[],"token":"private"}`,
	} {
		expectError(t, invoke(d, "PUT", "/api/state", invalid), 400)
	}
	if err := os.WriteFile(d.path, []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	expectError(t, invoke(d, "GET", "/api/state", ""), 500)
	expectError(t, invoke(d, "PUT", "/api/state", testLibrary), 500)
	data, err := os.ReadFile(d.path)
	if err != nil || string(data) != "corrupt" {
		t.Fatal("damaged original overwritten")
	}
}

func TestDesktopWeChatDoesNotPersistOrEchoToken(t *testing.T) {
	d := testDesktop(t)
	const token = "not-a-real-token-123456"
	const body = `{"token":"` + token + `"}`
	expectError(t, invoke(d, "POST", "/api/wechat", `{"token":" "}`), 400)
	expectError(t, invoke(d, "POST", "/api/wechat", strings.Repeat("x", 8200)), 413)
	d.fetch = func(ctx context.Context, credential string) ([]map[string]any, error) {
		if credential != token || ctx == nil {
			t.Fatal("incorrect credential forwarded")
		}
		return []map[string]any{{"title": "测试剧", "status": "unknown"}}, nil
	}
	res := invoke(d, "POST", "/api/wechat", body)
	if res.Code != 200 || !strings.Contains(res.Body.String(), `"records":[`) || strings.Contains(res.Body.String(), token) {
		t.Fatal("unexpected synchronization payload")
	}
	d.fetch = func(_ context.Context, credential string) ([]map[string]any, error) {
		return nil, errors.New("错误信息 " + credential)
	}
	res = invoke(d, "POST", "/api/wechat", body)
	expectError(t, res, 502)
	if strings.Contains(res.Body.String(), token) {
		t.Fatal("credential leaked in error")
	}
	d.fetch = func(_ context.Context, credential string) ([]map[string]any, error) {
		return []map[string]any{{"title": "测试剧", "note": "意外回显 " + credential}}, nil
	}
	res = invoke(d, "POST", "/api/wechat", body)
	expectError(t, res, 502)
	if strings.Contains(res.Body.String(), token) {
		t.Fatal("credential leaked in response")
	}
	files, err := os.ReadDir(filepath.Dir(d.path))
	if err != nil || len(files) != 0 {
		t.Fatal("sync should never write to disk")
	}
}

func TestDesktopHeartbeatAndIdleShutdown(t *testing.T) {
	d := testDesktop(t)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	done := make(chan error, 1)
	const timeout = 400 * time.Millisecond
	go func() { done <- d.serve(listener, timeout) }()
	client := http.Client{Timeout: time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	for i := 0; i < 3; i++ {
		time.Sleep(timeout / 2)
		req, err := http.NewRequest("GET", "http://"+listener.Addr().String()+"/api/ping", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Host = address
		req.Header.Set("X-Drama-Key", d.key)
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil || res.StatusCode != 200 || string(data) != `{"ok":true}` {
			t.Fatal("heartbeat failed")
		}
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("idle server did not stop")
	}
}
