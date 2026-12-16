package control

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const sampleID = "a7260539-49c6-46a2-993f-daa04c546c58"

func TestControlRequestDecoding(t *testing.T) {
	for _, body := range []string{`{"name":null}`, `{}{}`, `{"name":"x","Name":"y"}`, `{"name":"x","name":"x"}`, `{"name":"x","other":0}`, `{"name":"x"`, `["name"]`, `{"name":1}`} {
		var in struct{ Name string }
		if err := parse(httptest.NewRequest("POST", "/", strings.NewReader(body)), &in, "name"); !errors.Is(err, invalid) {
			t.Errorf("accepted %q", body)
		}
	}
	for _, body := range [][]byte{bytes.Repeat([]byte("a"), 65537), {0xff}} {
		if err := bufferBody(httptest.NewRequest("POST", "/", bytes.NewReader(body))); !errors.Is(err, invalid) {
			t.Error("accepted invalid body")
		}
	}
	var in struct {
		Expires *time.Time `json:"expires_at"`
	}
	if err := parse(httptest.NewRequest("POST", "/", strings.NewReader(`{"expires_at":null}`)), &in, "expires_at"); err != nil {
		t.Fatal(err)
	}
}

func TestCreditPreservesExternalRef(t *testing.T) {
	body := `{"project_id":"` + strings.ToUpper(sampleID) + `","external_ref":"  Ref  ","amount_micro":9007199254740991,"currency":"CNY"}`
	decode := func(input string) (credit, error) {
		return readCredit(httptest.NewRequest("POST", "/internal/v1/credits", strings.NewReader(input)))
	}
	c, err := decode(body)
	if err != nil || c.Ref != "  Ref  " || c.Amount != maxSafe || c.Project != sampleID {
		t.Fatalf("credit=%+v err=%v", c, err)
	}
	for _, change := range [][2]string{{"CNY", "cny"}, {"Ref", " "}, {"Ref", strings.Repeat("a", 129)}, {"9007199254740991", "9007199254740992"}, {"9007199254740991", "0"}, {"9007199254740991", "1.25"}, {"9007199254740991", "-3"}, {"external_ref", "externalRef"}, {strings.ToUpper(sampleID), "invalid-id"}} {
		if _, err := decode(strings.Replace(body, change[0], change[1], 1)); !errors.Is(err, invalid) {
			t.Errorf("unexpected success for %v", change)
		}
	}
}

func TestPaginationScopeAndTamper(t *testing.T) {
	s := Server{cfg: Config{HMACKey: bytes.Repeat([]byte("k"), 32)}}
	path := "/admin/v1/projects/" + sampleID + "/ledger?from=2026-01-01T00:00:00Z&to=2026-01-03T00:00:00Z"
	makeSession := func(path, tenant, user string) *session {
		return &session{r: httptest.NewRequest("GET", path, nil), tenant: tenant, user: user}
	}
	p, err := s.pagination(makeSession(path, "one", "anne"))
	if err != nil || p.size != 20 {
		t.Fatal(err)
	}
	at := time.Date(2026, 1, 2, 0, 0, 0, 123000, time.UTC)
	cursor := s.nextCursor(p, at, sampleID)
	next := path + "&limit=1&cursor=" + cursor
	p, err = s.pagination(makeSession(next, "one", "anne"))
	if err != nil || p.size != 1 || p.id != sampleID || p.before != at {
		t.Fatalf("cursor=%+v err=%v", p, err)
	}
	for _, a := range []*session{
		makeSession(next, "two", "anne"), makeSession(next, "one", "other"),
		makeSession(strings.Replace(next, sampleID, "another", 1), "one", "anne"),
		makeSession(strings.Replace(next, "01-03", "01-04", 1), "one", "anne"),
		makeSession(next+"xx", "one", "anne"), makeSession(path+"&limit=0", "one", "anne"),
		makeSession(path+"&limit=101", "one", "anne"),
	} {
		if _, err = s.pagination(a); !errors.Is(err, invalid) {
			t.Error("accepted out-of-scope or corrupt page request")
		}
	}
}

func TestReportIntervalAndQuery(t *testing.T) {
	path := "/admin/v1/projects/" + sampleID + "/ledger?from=2026-01-01T00:00:00Z&to="
	for _, tc := range []struct {
		to string
		ok bool
	}{
		{"2026-02-01T00:00:00Z", true}, {"2026-02-01T00:00:01Z", false}, {"2026-01-01T00:00:00Z", false}, {"", false},
	} {
		_, _, err := interval(httptest.NewRequest("GET", path+tc.to, nil))
		if (err == nil) != tc.ok {
			t.Errorf("to=%s err=%v", tc.to, err)
		}
	}
	for _, path := range []string{"/admin/v1/projects?limit=1&limit=2", "/admin/v1/projects?tenant_id=other", "/admin/v1/projects?from=1"} {
		if err := validateParams(httptest.NewRequest("GET", path, nil)); !errors.Is(err, invalid) {
			t.Errorf("accepted invalid query %s", path)
		}
	}
}

func TestSeparateCredentialsAndListeners(t *testing.T) {
	cfg := Config{Dev: true, DB: &pgxpool.Pool{}, TenantID: sampleID, Subject: "dev:test", AdminToken: "admin", FinanceToken: "finance", HMACKey: bytes.Repeat([]byte("a"), 32)}
	s, err := New(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	admin, finance := http.NewServeMux(), http.NewServeMux()
	s.RegisterAdmin(admin)
	s.RegisterFinance(finance)
	cfg.Dev = false
	if _, err = New(context.Background(), cfg); err == nil {
		t.Error("accepted fixed admin token in production")
	}
	cfg.AdminToken = ""
	prod, err := New(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	private := http.NewServeMux()
	prod.RegisterFinance(private)
	verified := &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{{}}}}
	for _, tc := range []struct {
		mux         *http.ServeMux
		path, token string
		conn        *tls.ConnectionState
		want        int
	}{
		{admin, "/admin/v1/projects", "finance", nil, 401},
		{admin, "/internal/v1/credits", "finance", nil, 404},
		{finance, "/admin/v1/projects", "admin", nil, 404},
		{finance, "/internal/v1/credits", "admin", nil, 401},
		{private, "/internal/v1/credits", "finance", nil, 401},
		{private, "/internal/v1/credits", "finance", &tls.ConnectionState{}, 401},
		{private, "/internal/v1/credits", "admin", verified, 401},
		{private, "/internal/v1/credits", "finance", verified, 400}, // auth succeeds, empty body is invalid
	} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("POST", tc.path, nil)
		r.TLS = tc.conn
		r.Header.Set("Authorization", "Bearer "+tc.token)
		tc.mux.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Errorf("%s got %d want %d", tc.path, w.Code, tc.want)
		}
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Add("Authorization", "Bearer admin")
	r.Header.Add("Authorization", "Bearer admin")
	if bearer(r) != "" {
		t.Error("accepted multiple Authorization headers")
	}
}
