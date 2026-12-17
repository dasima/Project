package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"supporthub/internal/search"
	"supporthub/internal/store"
)

const (
	runtimeHost   = "help.example.test"
	runtimeOrigin = "https://" + runtimeHost
	runtimeDSN    = "postgres://example.test/supporthub"
	runtimeSecret = "0123456789abcdef0123456789abcdef"
)

func TestRuntimeConfig(t *testing.T) {
	for _, tc := range []struct {
		name, addr, origin, secret, dsn string
		demo, envDemo, allowed          bool
	}{
		{"loopback-demo", "", "", "", "", true, true, true},
		{"ipv6-loopback", "[::1]:9020", "", "", "", true, false, true},
		{"public", "0.0.0.0:8080", runtimeOrigin + "/", runtimeSecret, runtimeDSN, false, false, true},
		{"ipv6-public", "[::]:8080", runtimeOrigin, runtimeSecret, runtimeDSN, false, false, true},
		{"invalid-port", "127.0.0.1:65536", "", "", "", false, false, false},
		{"missing-port", "0.0.0.0", runtimeOrigin, runtimeSecret, runtimeDSN, false, false, false},
		{"missing-origin", ":8080", "", runtimeSecret, runtimeDSN, false, false, false},
		{"demo-flag", ":8080", runtimeOrigin, runtimeSecret, runtimeDSN, true, false, false},
		{"demo-env", ":8080", runtimeOrigin, runtimeSecret, runtimeDSN, false, true, false},
		{"missing-db", ":8080", runtimeOrigin, runtimeSecret, "", false, false, false},
		{"short-secret", ":8080", runtimeOrigin, runtimeSecret[:31], runtimeDSN, false, false, false},
		{"http", ":8080", "http://" + runtimeHost, runtimeSecret, runtimeDSN, false, false, false},
		{"userinfo", ":8080", "https://user@" + runtimeHost, runtimeSecret, runtimeDSN, false, false, false},
		{"path", ":8080", runtimeOrigin + "/help", runtimeSecret, runtimeDSN, false, false, false},
		{"query", ":8080", runtimeOrigin + "?p=1", runtimeSecret, runtimeDSN, false, false, false},
		{"loopback-proxy-demo", "127.0.0.1:8080", runtimeOrigin, runtimeSecret, runtimeDSN, true, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("SUPPORT_ADDR", tc.addr)
			t.Setenv("SUPPORT_PORT", "")
			t.Setenv("SUPPORT_PUBLIC_ORIGIN", tc.origin)
			t.Setenv("SUPPORT_SESSION_SECRET", tc.secret)
			t.Setenv("SUPPORT_DEMO", "")
			if tc.envDemo {
				t.Setenv("SUPPORT_DEMO", "1")
			}
			c, err := config(tc.demo, tc.dsn)
			if (err == nil) != tc.allowed {
				t.Fatalf("expected allowed=%t, error=%v", tc.allowed, err)
			}
			if !tc.allowed {
				return
			}
			if c.secret == "" {
				t.Error("missing signing secret")
			}
			if tc.origin != "" && (c.host != runtimeHost || c.origin != runtimeOrigin || c.secret != runtimeSecret) {
				t.Error("external origin or shared key was not preserved")
			}
			if tc.addr == "" && c.addr != "127.0.0.1:18361" {
				t.Errorf("unexpected default listener %s", c.addr)
			}
		})
	}
}

func runtimeApp() *app {
	return &app{cfg: &runtimeConfig{host: runtimeHost, origin: runtimeOrigin, secret: runtimeSecret}, token: runtimeSecret, pass: "test-only-password"}
}

func runtimeRequest(h http.Handler, host, origin, path, body string, cookies ...*http.Cookie) *httptest.ResponseRecorder {
	method := http.MethodGet
	if body != "" {
		method = http.MethodPost
	}
	// The upstream ingress terminates TLS. The in-cluster transport is HTTP.
	r := httptest.NewRequest(method, "http://"+host+path, strings.NewReader(body))
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	for _, c := range cookies {
		r.AddCookie(c)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestRuntimeHostAndOrigin(t *testing.T) {
	external, local := runtimeApp().handler(), (&app{cfg: &runtimeConfig{}}).handler()
	for _, tc := range []struct {
		h            http.Handler
		host, origin string
		allowed      bool
	}{
		{external, runtimeHost, runtimeOrigin, true},
		{external, strings.ToUpper(runtimeHost), "", true},
		{external, "other.example.test", runtimeOrigin, false},
		{external, runtimeHost, "https://other.example.test", false},
		{external, runtimeHost, "http://" + runtimeHost, false},
		{external, runtimeHost, "null", false},
		{external, runtimeHost + ":8443", runtimeOrigin, false},
		{local, "127.0.0.1:18361", "http://127.0.0.1:18361", true},
		{local, "localhost:18361", "", true},
		{local, "[::1]:18361", "http://[::1]:18361", true},
		{local, "localhost:18361", "http://localhost:18362", false},
		{local, runtimeHost, "", false},
	} {
		for _, path := range []string{"/", "/api/ops/state"} {
			w := runtimeRequest(tc.h, tc.host, tc.origin, path, "")
			want := http.StatusForbidden
			if tc.allowed {
				want = http.StatusOK
				if path != "/" {
					want = http.StatusUnauthorized
				}
			}
			if w.Code != want {
				t.Errorf("host %s origin %q path %s: got %d want %d", tc.host, tc.origin, path, w.Code, want)
			}
			if !tc.allowed && len(w.Result().Cookies()) > 0 {
				t.Error("rejected origin received a cookie")
			}
		}
	}
}

func TestRuntimeOpsAcrossReplicas(t *testing.T) {
	t.Setenv("SUPPORT_SEARCH", "")
	a, b := runtimeApp(), runtimeApp()
	now := time.Unix(1800000000, 0)
	sid := digest("session-one")
	token := a.issue(sid, now)
	if !b.verify(token, sid, now.Add(8*time.Hour-time.Second)) {
		t.Fatal("shared signing key did not verify on the second replica")
	}
	if b.verify(token, sid, now.Add(8*time.Hour)) || b.verify(token, digest("session-two"), now) || b.verify(token+"x", sid, now) || b.verify("invalid", sid, now) {
		t.Fatal("expired, unbound or malformed token accepted")
	}
	rotated := runtimeApp()
	rotated.token = "different-shared-key"
	if rotated.verify(token, sid, now) {
		t.Fatal("old signing secret still accepted")
	}
	rotated.token = b.token
	rotated.pass = "changed-test-password"
	if rotated.verify(token, sid, now) {
		t.Fatal("password rotation did not invalidate previous sessions")
	}

	// Verify that actual cookies issued by one replica are accepted by another.
	db := runtimeDB(t)
	initializeRuntimeDB(t, db)
	b.db = db
	b.engine = search.New()
	login := runtimeRequest(a.handler(), runtimeHost, runtimeOrigin, "/api/login", `{"password":"test-only-password"}`)
	if login.Code != 200 {
		t.Fatalf("login returned %d", login.Code)
	}
	cookies := map[string]*http.Cookie{}
	for _, c := range login.Result().Cookies() {
		cookies[c.Name] = c
		if !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteStrictMode || c.Path != "/api/" {
			t.Errorf("unexpected attributes on %s", c.Name)
		}
	}
	user, ops := cookies["cloud_session"], cookies["cloud_ops"]
	if user == nil || ops == nil || ops.MaxAge != 8*3600 || user.MaxAge != 30*86400 {
		t.Fatal("missing or invalid cookie lifetimes")
	}
	h := b.handler()
	if w := runtimeRequest(h, runtimeHost, runtimeOrigin, "/api/ops/state", "", user, ops); w.Code != 200 || len(w.Result().Cookies()) != 0 {
		t.Fatalf("second replica did not preserve the login, status %d", w.Code)
	}
	tampered := *user
	tampered.Value += "x"
	w := runtimeRequest(h, runtimeHost, runtimeOrigin, "/api/ops/state", "", &tampered, ops)
	fresh := w.Result().Cookies()
	if w.Code != 401 || len(fresh) != 1 || fresh[0].Name != "cloud_session" || fresh[0].Value == user.Value {
		t.Fatal("invalid browser signature should receive a fresh, unprivileged session")
	}
	if w := runtimeRequest(h, runtimeHost, runtimeOrigin, "/api/ops/state", "", fresh[0], ops); w.Code != 401 {
		t.Fatal("ops cookie could be moved to a new browser session")
	}
}

func runtimeDB(t *testing.T) *store.Store {
	t.Helper()
	db, err := store.Open(context.Background(), "", filepath.Join(t.TempDir(), "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func initializeRuntimeDB(t *testing.T, db *store.Store) {
	t.Helper()
	b, err := json.Marshal(initial())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Save(context.Background(), b, 0); err != nil {
		t.Fatal(err)
	}
}

func TestRuntimeProofAndHealth(t *testing.T) {
	a := runtimeApp()
	a.cfg.proofDir = t.TempDir()
	for name, contents := range map[string]string{
		"MP_verify_test-01.txt": "test-verification-token",
		"too_large.txt":         strings.Repeat("x", 65537),
		"private.json":          "sensitive",
		"other.name.txt":        "unapproved",
	} {
		if err := os.WriteFile(filepath.Join(a.cfg.proofDir, name), []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
	h := a.handler()
	w := runtimeRequest(h, runtimeHost, "", "/MP_verify_test-01.txt", "")
	if w.Code != 200 || w.Body.String() != "test-verification-token" || w.Header().Get("Content-Type") != "text/plain; charset=utf-8" {
		t.Fatal("verification file did not match")
	}
	for _, path := range []string{"/missing.txt", "/too_large.txt", "/private.json", "/other.name.txt", "/assets/"} {
		if got := runtimeRequest(h, runtimeHost, "", path, "").Code; got != 404 {
			t.Errorf("%s: got %d want 404", path, got)
		}
	}
	if w := runtimeRequest(h, "other.example.test", "", "/MP_verify_test-01.txt", ""); w.Code != 403 {
		t.Error("proof exposed on another host")
	}
	probe := func(state string, wantReady int) {
		t.Helper()
		for path, want := range map[string]int{"/livez": 200, "/readyz": wantReady} {
			got := runtimeRequest(h, "10.0.0.1:8080", "", path, "")
			if got.Code != want || got.Body.Len() != 0 {
				t.Errorf("%s %s returned %d, want %d and empty body", state, path, got.Code, want)
			}
		}
	}
	probe("unconnected", 503)
	a.db = runtimeDB(t)
	probe("empty database", 503)
	initializeRuntimeDB(t, a.db)
	probe("initialized", 200)
	a.cfg.draining.Store(true)
	probe("draining", 503)
}
