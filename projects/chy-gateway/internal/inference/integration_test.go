package inference_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"chy/gateway/internal/inference"
	"chy/gateway/internal/observe"
	"chy/gateway/internal/provider"
	"chy/gateway/internal/settle"
	"chy/gateway/internal/store"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

// Use disposable services and run packages serially (-p 1): the settlement
// consumer claims work from a global queue. Every fixture owns unique project
// and model IDs. No global catalog sync, Redis flush or ledger deletion.
func TestInferencePostgresRedis(t *testing.T) {
	dsn, redisURL := os.Getenv("CHY_TEST_DATABASE_URL"), os.Getenv("CHY_TEST_REDIS_URL")
	if dsn == "" || redisURL == "" {
		t.Skip("set CHY_TEST_DATABASE_URL and CHY_TEST_REDIS_URL for integration tests")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	db, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err = store.Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	opts, err := redis.ParseURL(redisURL)
	if err != nil {
		t.Fatal("invalid CHY_TEST_REDIS_URL")
	}
	cache := redis.NewClient(opts)
	defer cache.Close()
	if err = cache.Ping(ctx).Err(); err != nil {
		t.Fatal(err)
	}

	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	const opening = 100_000
	tenant, channel, model := uuid.NewString(), uuid.NewString(), "test-"+uuid.NewString()
	channelName := "mock-" + channel
	hmacKey := bytes.Repeat([]byte{7}, 32)
	exec(`INSERT INTO chy.tenants(tenant_id,name) VALUES ($1,'inference-test')`, tenant)
	exec(`INSERT INTO chy.models(model_id,enabled,context_limit,max_output_tokens) VALUES ($1,true,8192,2048)`, model)
	exec(`INSERT INTO chy.prices(model_id,input_per_million_micro,output_per_million_micro,effective_at)
	VALUES ($1,1000000,2000000,now()-interval '1 hour')`, model)
	exec(`INSERT INTO chy.channels(channel_id,name,endpoint_ref,secret_ref,contract_ref,allowed_regions,resale_allowed,valid_until,enabled)
	VALUES ($1,$2,'mock','mock','local-only',ARRAY['DEMO'],true,now()+interval '1 day',true)`, channel, channelName)
	exec(`INSERT INTO chy.routes(model_id,channel_id,upstream_model,enabled,buy_input_per_million_micro,buy_output_per_million_micro)
	VALUES ($1,$2,'mock',true,500000,500000)`, model, channel)
	grant := func(id string) {
		t.Helper()
		exec(`INSERT INTO chy.project_models(tenant_id,project_id,model_id,enabled) VALUES ($1,$2,$3,true)`, tenant, id, model)
	}
	seed := func(balance, rpm int) (string, string) {
		t.Helper()
		id := uuid.NewString()
		seed := sha256.Sum256([]byte(uuid.NewString()))
		token := "chy_" + base64.RawURLEncoding.EncodeToString(seed[:])
		mac := hmac.New(sha256.New, hmacKey)
		mac.Write([]byte(token))
		exec(`INSERT INTO chy.projects(tenant_id,project_id,name,rpm_limit) VALUES ($1,$2,'inference-test',$3)`, tenant, id, rpm)
		exec(`INSERT INTO chy.wallets(tenant_id,project_id,balance_micro) VALUES ($1,$2,$3)`, tenant, id, balance)
		if balance > 0 {
			exec(`INSERT INTO chy.ledger(tenant_id,project_id,kind,delta_micro,external_ref) VALUES ($1,$2,'credit',$3,$4)`, tenant, id, balance, uuid.NewString())
		}
		exec(`INSERT INTO chy.api_keys(tenant_id,project_id,name,prefix,key_hash) VALUES ($1,$2,'test',$3,$4)`, tenant, id, token[:12], mac.Sum(nil))
		return id, token
	}
	project, token := seed(opening, 120)
	grant(project)
	other, otherToken := seed(0, 120)
	mux := http.NewServeMux()
	inference.New(inference.Config{DB: db, Redis: cache, HMACKey: hmacKey, Dev: true, Accounts: map[string]provider.Account{channelName: {Provider: "mock"}}, Client: &http.Client{Timeout: time.Second}}).Register(mux)
	handler := observe.HTTP(mux)

	const chat = "/v1/chat/completions"
	const native = "/v1/messages"
	const count = native + "/count_tokens"
	const wallet = "/v1/balance"
	const models = "/v1/models"
	const status = "/v1/requests/"
	post := fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"hello"}],"max_tokens":16}`, model)
	stream := strings.TrimSuffix(post, "}") + `,"stream":true}`
	estimate := strings.Replace(post, `,"max_tokens":16`, "", 1)
	call := func(path, body, bearer, apiKey, idem string) *httptest.ResponseRecorder {
		method := "GET"
		if body != "" {
			method = "POST"
		}
		r := httptest.NewRequestWithContext(ctx, method, path, strings.NewReader(body))
		if bearer != "" {
			r.Header.Set("Authorization", "Bearer "+bearer)
		}
		if apiKey != "" {
			r.Header.Set("x-api-key", apiKey)
		}
		if idem != "" {
			r.Header.Set("Idempotency-Key", idem)
		}
		if body != "" {
			r.Header.Set("Content-Type", "application/json")
		}
		if strings.HasPrefix(path, native) {
			r.Header.Set("anthropic-version", "2023-06-01")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	check := func(w *httptest.ResponseRecorder, want int) map[string]any {
		t.Helper()
		if w.Code != want || uuid.Validate(w.Header().Get("X-Request-Id")) != nil {
			t.Fatalf("want status %d and a trace ID, got %d, response %s", want, w.Code, w.Body)
		}
		var msg map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &msg); err != nil {
			t.Fatal(err)
		}
		return msg
	}
	balance := func(want float64) {
		t.Helper()
		b := check(call(wallet, "", token, "", ""), 200)
		if b["project_id"] != project || b["balance_micro"] != want || b["available_micro"] != want || b["held_micro"] != float64(0) {
			t.Fatalf("unexpected wallet: %v", b)
		}
	}

	check(call(models, "", "", "", ""), 401)
	check(call(wallet, "", "invalid", "", ""), 401)
	check(call(count, estimate, token, otherToken, ""), 401)
	check(call(chat, post, token, "", ""), 400)
	check(call(chat, strings.Replace(post, `"max_tokens":16`, `"max_tokens":2049`, 1), token, "", "limit-too-large"), 400)
	check(call(chat, post, otherToken, "", "not-granted"), 403)
	grant(other)
	check(call(chat, post, otherToken, "", "no-money"), 402)
	catalog := check(call(models, "", token, "", ""), 200)
	list, ok := catalog["data"].([]any)
	if !ok || len(list) != 1 || list[0].(map[string]any)["id"] != model {
		t.Fatalf("unexpected catalog: %v", catalog)
	}
	counter := check(call(count+"?beta=true", estimate, "", token, ""), 200)
	if counter["input_tokens"] != float64(1) {
		t.Fatal(counter)
	}
	rejected := check(call(native, strings.Replace(post, `"hello"`, `[{"type":"image"}]`, 1), "", token, ""), 400)
	if rejected["type"] != "error" || rejected["request_id"] == nil {
		t.Fatal("missing native error envelope")
	}
	balance(opening)

	first := call(chat, post, token, "", "first-chat")
	reply := check(first, 200)
	id := first.Header().Get("X-Request-Id")
	if reply["id"] != id || reply["model"] != model || !strings.Contains(first.Body.String(), `"content":"OK"`) {
		t.Fatal("invalid chat reply")
	}
	check(call(status+id, "", otherToken, "", ""), 404)
	before := check(call(status+id, "", token, "", ""), 200)
	if before["status"] != "succeeded" || before["settlement_status"] != "pending" || before["charged_micro"] != nil {
		t.Fatal(before)
	}
	for code, body := range map[string]string{
		"duplicate_request":    strings.TrimSuffix(post, "}") + `,"stream":false,"n":1}`,
		"idempotency_conflict": strings.Replace(post, "hello", "different", 1),
	} {
		conflict := check(call(chat, body, token, "", "first-chat"), 409)
		detail, ok := conflict["error"].(map[string]any)
		if !ok || detail["code"] != code || detail["request_id"] != id {
			t.Fatalf("wrong conflict: %v", conflict)
		}
	}

	ids := []string{id}
	for _, tc := range []struct{ path, bearer, apiKey, key, delta, end string }{
		{chat, token, "", "streaming-chat", "\"content\":\"OK\"", "data: [DONE]"},
		{native + "?beta=true", "", token, "", "event: content_block_delta", "event: message_stop"},
	} {
		w := call(tc.path, stream, tc.bearer, tc.apiKey, tc.key)
		out := w.Body.String()
		if w.Code != 200 || !w.Flushed || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/event-stream") ||
			!strings.Contains(out, tc.delta) || strings.Count(out, tc.end) != 1 || strings.Index(out, tc.delta) > strings.Index(out, tc.end) || strings.Contains(out, "event: error") {
			t.Fatalf("bad stream for %s, status %d, body %s", tc.path, w.Code, out)
		}
		ids = append(ids, w.Header().Get("X-Request-Id"))
	}
	for range 2 {
		w := call(native, post, token, "", "")
		if m := check(w, 200); m["type"] != "message" || m["model"] != model {
			t.Fatal(m)
		}
		ids = append(ids, w.Header().Get("X-Request-Id"))
	}

	// Simultaneous delivery of one new intent must cause a single reservation.
	responses := make(chan *httptest.ResponseRecorder, 4)
	for range cap(responses) {
		go func() { responses <- call(chat, post, token, "", "concurrent-chat") }()
	}
	created := 0
	for range cap(responses) {
		w := <-responses
		if w.Code == 200 {
			created++
			ids = append(ids, w.Header().Get("X-Request-Id"))
		} else {
			check(w, 409)
		}
	}
	if created != 1 {
		t.Fatalf("concurrent identical requests accepted %d times", created)
	}
	var pending, held, walletHeld int64
	err = db.QueryRow(ctx, `SELECT count(*),coalesce(sum(reserved_micro),0)::bigint,
	(SELECT held_micro FROM chy.wallets WHERE project_id=$1)
	FROM chy.requests WHERE project_id=$1 AND settlement_status='pending'`, project).Scan(&pending, &held, &walletHeld)
	if err != nil || pending != int64(len(ids)) || held <= 0 || held != walletHeld {
		t.Fatalf("pending=%d reserved=%d wallet held=%d err=%v", pending, held, walletHeld, err)
	}

	for range 64 {
		busy, err := settle.ProcessOne(ctx, db)
		if err != nil {
			t.Fatal(err)
		}
		if !busy {
			break
		}
	}
	// mock returns 1 input + 1 output. At the pinned rates this costs 3 micro.
	for _, requestID := range ids {
		s := check(call(status+requestID, "", token, "", ""), 200)
		if s["settlement_status"] != "settled" || s["charged_micro"] != float64(3) || s["request_id"] != requestID {
			t.Fatalf("wrong settlement: %v", s)
		}
	}
	var settled, charges, requests int
	err = db.QueryRow(ctx, `SELECT count(*),
	(SELECT count(*) FROM chy.ledger WHERE project_id=$1 AND kind='charge' AND delta_micro=-3),
	(SELECT count(*) FROM chy.requests WHERE project_id=$1)
	FROM chy.requests r JOIN chy.usage_records u USING(request_id)
	JOIN chy.attempts a ON a.request_id=r.request_id AND a.attempt_no=u.attempt_no
	JOIN chy.outbox o ON o.request_id=r.request_id AND o.event_type='settle'
	WHERE r.project_id=$1 AND o.status='done' AND a.status='succeeded'
	AND u.input_tokens=1 AND u.output_tokens=1 AND a.cost_micro=1`, project).Scan(&settled, &charges, &requests)
	if err != nil || settled != len(ids) || charges != settled || requests != settled {
		t.Fatalf("settled=%d debits=%d requests=%d err=%v", settled, charges, requests, err)
	}
	balance(float64(opening - 3*len(ids)))

	// A count request, a generation and a read have distinct project limits.
	// The two generation protocols must share one rolling window.
	limited, limitedKey := seed(opening, 1)
	grant(limited)
	check(call(count, estimate, "", limitedKey, ""), 200)
	second := call(count, estimate, "", limitedKey, "")
	check(second, 429)
	if second.Header().Get("Retry-After") == "" {
		t.Fatal("missing Retry-After")
	}
	check(call(chat, post, limitedKey, "", "limited-chat"), 200)
	check(call(native, post, "", limitedKey, ""), 429)
	check(call(wallet, "", limitedKey, "", ""), 200)
	check(call(models, "", limitedKey, "", ""), 429)
	for _, p := range []string{project, other, limited} {
		root := "chy:rl:{mock:mock}:p:" + p
		prefixes := []string{root + ":gen:", "chy:rl:{read:" + p + "}:"}
		if p != other {
			prefixes = append(prefixes, root+":count:")
		}
		for _, prefix := range prefixes {
			if n, err := cache.ZCard(ctx, prefix+"rpm").Result(); err != nil || n < 1 || (p == limited && n != 1) {
				t.Fatalf("unexpected rolling count %s: %d, err=%v", prefix, n, err)
			}
			if n, err := cache.ZCard(ctx, prefix+"active").Result(); err != nil || n != 0 {
				t.Fatalf("unexpected active leases %s: %d, err=%v", prefix, n, err)
			}
		}
	}
	if processed, err := settle.ProcessOne(ctx, db); err != nil || !processed {
		t.Fatalf("settle limited project: processed=%v, err=%v", processed, err)
	}
	exec(`UPDATE chy.api_keys SET status='revoked', revoked_at=now() WHERE project_id=$1`, project)
	check(call(models, "", token, "", ""), 401)
}
