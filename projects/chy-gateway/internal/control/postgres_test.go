package control

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"chy/gateway/internal/store"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Use a disposable database. Every run owns a separate tenant and the test
// deliberately keeps immutable financial and audit rows intact.
func TestControlPostgres(t *testing.T) {
	dsn := os.Getenv("CHY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set CHY_TEST_DATABASE_URL to an isolated PostgreSQL database")
	}
	ctx, stop := context.WithTimeout(t.Context(), time.Minute)
	defer stop()
	db, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err = store.Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	exec := func(query string, args ...any) {
		t.Helper()
		if _, e := db.Exec(ctx, query, args...); e != nil {
			t.Fatal(e)
		}
	}
	tenant, user, other := uuid.NewString(), uuid.NewString(), uuid.NewString()
	subject := "test|" + user
	exec(`INSERT INTO chy.tenants(tenant_id,name) VALUES($1,'control-test'),($2,'control-test-2')`, tenant, other)
	exec(`INSERT INTO chy.users(user_id,subject) VALUES($1,$2)`, user, subject)
	exec(`INSERT INTO chy.memberships(tenant_id,user_id,role) VALUES($1,$2,'owner'),($3,$2,'owner')`, tenant, user, other)
	config := Config{DB: db, Dev: true, TenantID: tenant, Subject: subject, AdminToken: "test-admin", FinanceToken: "test-finance", HMACKey: bytes.Repeat([]byte{7}, 32)}
	s, err := New(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	admin, finance := http.NewServeMux(), http.NewServeMux()
	s.RegisterAdmin(admin)
	s.RegisterFinance(finance)
	config.TenantID = other
	second, err := New(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	otherAdmin := http.NewServeMux()
	second.RegisterAdmin(otherAdmin)
	call := func(m *http.ServeMux, method, path, body, key string) *httptest.ResponseRecorder {
		r := httptest.NewRequestWithContext(ctx, method, path, strings.NewReader(body))
		token := config.AdminToken
		if m == finance {
			token = config.FinanceToken
		}
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("Content-Type", "application/json")
		if key != "" {
			r.Header.Set("Idempotency-Key", key)
		}
		w := httptest.NewRecorder()
		w.Header().Set("X-Request-Id", uuid.NewString())
		m.ServeHTTP(w, r)
		return w
	}
	check := func(w *httptest.ResponseRecorder, status int) object {
		t.Helper()
		if w.Code != status {
			t.Fatalf("expected %d, got %d", status, w.Code)
		}
		out := object{}
		if status != 204 {
			if e := json.Unmarshal(w.Body.Bytes(), &out); e != nil {
				t.Fatal(e)
			}
		}
		return out
	}
	const projects = "/admin/v1/projects"
	const idem = "project-test"
	p := check(call(admin, "POST", projects, `{"name":" test "}`, idem), 201)
	id := p["project_id"].(string)
	if p["tenant_id"] != tenant || p["name"] != "test" {
		t.Fatal("project tenant or name mismatch")
	}
	repeat := check(call(admin, "POST", projects, `{"name":"test"}`, idem), 200)
	if repeat["project_id"] != id {
		t.Fatal("project replay returned a different ID")
	}
	check(call(admin, "POST", projects, `{"name":"changed"}`, idem), 409)
	check(call(admin, "POST", projects, `{"name":"another"}`, "project-next"), 201)
	first := check(call(admin, "GET", projects+"?limit=1", "", ""), 200)
	secondPage := check(call(admin, "GET", projects+"?limit=1&cursor="+first["next_cursor"].(string), "", ""), 200)
	if len(secondPage["data"].([]any)) != 1 || secondPage["next_cursor"] != nil {
		t.Fatal("invalid final page")
	}
	path := projects + "/" + id
	check(call(otherAdmin, "GET", path, "", ""), 404)
	check(call(admin, "GET", path, "", ""), 200)
	keys := path + "/keys"
	check(call(admin, "POST", keys, `{"name":"test","expires_at":"2000-01-01T00:00:00Z"}`, "issue-key"), 400)
	issuedKey := check(call(admin, "POST", keys, `{"name":"test"}`, "issue-key"), 201)
	keyID := issuedKey["key_id"].(string)
	secret := issuedKey["secret"].(string)
	var hash []byte
	if err = db.QueryRow(ctx, `SELECT key_hash FROM chy.api_keys WHERE key_id=$1`, keyID).Scan(&hash); err != nil || !bytes.Equal(hash, digest(config.HMACKey, secret)) {
		t.Fatal("issued key hash mismatch", err)
	}
	replay := check(call(admin, "POST", keys, `{"name":"test","expires_at":null}`, "issue-key"), 409)
	if _, ok := replay["secret"]; ok || replay["error"].(map[string]any)["code"] != "key_already_issued" {
		t.Fatal("unexpected key replay")
	}
	check(call(admin, "POST", keys, `{"name":"another"}`, "issue-key"), 409)
	list := call(admin, "GET", keys, "", "")
	check(list, 200)
	if strings.Contains(list.Body.String(), secret) || strings.Contains(list.Body.String(), "key_hash") {
		t.Fatal("key leaked through list")
	}
	check(call(otherAdmin, "DELETE", keys+"/"+keyID, "", ""), 404)
	check(call(admin, "DELETE", keys+"/"+keyID, "", ""), 204)
	check(call(admin, "DELETE", keys+"/"+keyID, "", ""), 204)
	const credits = "/internal/v1/credits"
	ref := uuid.NewString()
	body := func(ref string, amount int64) string {
		return fmt.Sprintf(`{"project_id":%q,"currency":"CNY","external_ref":%q,"amount_micro":%d}`, id, ref, amount)
	}
	results := make(chan *httptest.ResponseRecorder, 8)
	for range cap(results) {
		go func() { results <- call(finance, "POST", credits, body(ref, 500), "") }()
	}
	created := 0
	var receiptID string
	for range cap(results) {
		w := <-results
		if w.Code == 201 {
			created++
		} else if w.Code != 200 {
			t.Fatalf("concurrent credit failed with %d", w.Code)
		}
		receipt := check(w, w.Code)
		got := receipt["ledger_id"].(string)
		if receiptID != "" && receiptID != got {
			t.Fatal("duplicate ledger entry")
		}
		receiptID = got
	}
	if created != 1 {
		t.Fatalf("created %d receipts", created)
	}
	check(call(finance, "POST", credits, body(ref, 499), ""), 409)
	secondRef := uuid.NewString()
	check(call(finance, "POST", credits, body(secondRef, maxSafe), ""), 400)
	check(call(finance, "POST", credits, body(secondRef, 100), ""), 201)
	var balance, issuedCount, revokedCount, creditCount int64
	err = db.QueryRow(ctx, `SELECT w.balance_micro,
   count(*) FILTER(WHERE a.action='key.issue'),count(*) FILTER(WHERE a.action='key.revoke'),
   count(*) FILTER(WHERE a.action='ledger.credit')
   FROM chy.wallets w JOIN chy.audit_log a ON a.project_id=w.project_id WHERE w.project_id=$1 GROUP BY w.balance_micro`, id).
		Scan(&balance, &issuedCount, &revokedCount, &creditCount)
	if err != nil || balance != 600 || issuedCount != 1 || revokedCount != 1 || creditCount != 2 {
		t.Fatalf("balance/audit mismatch %d/%d/%d/%d err=%v", balance, issuedCount, revokedCount, creditCount, err)
	}
	now := time.Now().UTC()
	window := "?from=" + now.Add(-time.Hour).Format(time.RFC3339) + "&to=" + now.Add(time.Hour).Format(time.RFC3339)
	ledger := check(call(admin, "GET", path+"/ledger"+window+"&limit=1", "", ""), 200)
	if ledger["data"].([]any)[0].(map[string]any)["request_id"] != nil {
		t.Fatal("credit linked to request")
	}
	check(call(admin, "GET", path+"/ledger"+window+"&limit=1&cursor="+ledger["next_cursor"].(string), "", ""), 200)
	usage := check(call(admin, "GET", path+"/usage"+window, "", ""), 200)
	if usage["request_count"] != float64(0) || usage["charged_micro"] != float64(0) {
		t.Fatal("expected empty usage")
	}
	exec(`UPDATE chy.memberships SET role='developer' WHERE tenant_id=$1 AND user_id=$2`, tenant, user)
	check(call(admin, "GET", keys, "", ""), 200)
	check(call(admin, "POST", keys, `{"name":"another"}`, "issue-new"), 403)
	check(call(admin, "GET", path+"/usage"+window, "", ""), 403)
	exec(`UPDATE chy.memberships SET status='disabled' WHERE tenant_id=$1 AND user_id=$2`, tenant, user)
	check(call(admin, "GET", path, "", ""), 403)
}
