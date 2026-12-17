package inference_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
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

// The application uses its production authorization and billing paths. The
// transport terminates every outbound request locally, even for a bad target.
type fixtureTransport func(*http.Request) (*http.Response, error)

func (f fixtureTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestProviderOutcomesPostgresRedis(t *testing.T) {
	dsn, redisURL := os.Getenv("CHY_TEST_DATABASE_URL"), os.Getenv("CHY_TEST_REDIS_URL")
	if dsn == "" || redisURL == "" {
		t.Skip("set CHY_TEST_DATABASE_URL and CHY_TEST_REDIS_URL to disposable services")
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
	const opening int64 = 100000
	const fixtureKey = "local-fixture-only"
	const upstreamModel = "vendor-model"
	tenant, project, channel := uuid.NewString(), uuid.NewString(), uuid.NewString()
	model := "outcome-" + uuid.NewString()
	name := "test-" + channel
	platformKey := bytes.Repeat([]byte{9}, 32)
	keySeed := sha256.Sum256([]byte(uuid.NewString()))
	token := "chy_" + base64.RawURLEncoding.EncodeToString(keySeed[:])
	mac := hmac.New(sha256.New, platformKey)
	mac.Write([]byte(token))
	exec(`INSERT INTO chy.tenants(tenant_id,name) VALUES ($1,'outcomes-test')`, tenant)
	exec(`INSERT INTO chy.projects(tenant_id,project_id,name) VALUES ($1,$2,'outcomes-test')`, tenant, project)
	exec(`INSERT INTO chy.wallets(tenant_id,project_id,balance_micro) VALUES ($1,$2,$3)`, tenant, project, opening)
	exec(`INSERT INTO chy.ledger(tenant_id,project_id,kind,delta_micro,external_ref) VALUES ($1,$2,'credit',$3,$4)`, tenant, project, opening, uuid.NewString())
	exec(`INSERT INTO chy.api_keys(tenant_id,project_id,name,prefix,key_hash) VALUES ($1,$2,'tests',$3,$4)`, tenant, project, token[:12], mac.Sum(nil))
	exec(`INSERT INTO chy.models(model_id,enabled) VALUES ($1,true)`, model)
	exec(`INSERT INTO chy.prices(model_id,input_per_million_micro,output_per_million_micro,effective_at)
	VALUES ($1,1000000,2000000,now()-interval '1 hour')`, model)
	exec(`INSERT INTO chy.project_models(tenant_id,project_id,model_id,enabled) VALUES ($1,$2,$3,true)`, tenant, project, model)
	exec(`INSERT INTO chy.channels(channel_id,name,endpoint_ref,secret_ref,contract_ref,allowed_regions,resale_allowed,valid_until,enabled)
	VALUES ($1,$2,'openai','CHY_PROVIDER_FIXTURE','isolated-fixture',ARRAY['US'],true,now()+interval '1 day',true)`, channel, name)
	exec(`INSERT INTO chy.routes(model_id,channel_id,upstream_model,enabled,buy_input_per_million_micro,buy_output_per_million_micro)
	VALUES ($1,$2,$3,true,500000,1000000)`, model, channel, upstreamModel)

	// One synthetic response per accepted call. Never retry or switch route
	// after partial output or ambiguous upstream failure.
	const vendorError = `{"error":{"message":"private-error-body"}}`
	const success = `{"id":"vendor-id","model":"vendor-model","choices":[{"index":0,"message":{"role":"assistant","content":"fixture output"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}`
	const interrupted = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"},\"finish_reason\":null}]}\n\nevent: error\ndata: " + vendorError + "\n\n"
	type outcome struct {
		name                 string
		upstream, client     int
		reply, status, state string
	}
	cases := []outcome{
		{"invalid", 400, 400, vendorError, "failed", "released"},
		{"rate", 429, 503, vendorError, "failed", "released"},
		{"timeout", 408, 503, vendorError, "unknown", "review"},
		{"unavailable", 503, 503, vendorError, "unknown", "review"},
		{"interrupted", 200, 200, interrupted, "unknown", "review"},
		{"completed", 200, 200, success, "succeeded", "pending"},
	}
	var calls int
	var active outcome
	transport := fixtureTransport(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		calls++
		if active.upstream == 0 {
			return nil, fmt.Errorf("unexpected dispatch")
		}
		if r.Method != "POST" || r.URL.String() != "https://api.openai.com/v1/chat/completions" || r.Header.Get("Authorization") != "Bearer "+fixtureKey ||
			r.Header.Get("X-Chy-Region") != "" || r.Header.Get("Idempotency-Key") != "" {
			t.Error("wrong provider endpoint, authorization, or forwarded private headers")
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body["model"] != upstreamModel || body["max_completion_tokens"] != float64(16) || body["stream"] != (active.reply == interrupted) {
			t.Error("incorrect OpenAI request mapping")
		}
		return &http.Response{StatusCode: active.upstream, Header: http.Header{"X-Request-Id": {"vendor-ref-123"}}, Body: io.NopCloser(strings.NewReader(active.reply))}, nil
	})
	mux := http.NewServeMux()
	inference.New(inference.Config{DB: db, Redis: cache, HMACKey: platformKey, Dev: false,
		Accounts: map[string]provider.Account{name: {Provider: "openai", Key: fixtureKey}},
		Client:   &http.Client{Transport: transport, Timeout: 2 * time.Second}}).Register(mux)
	handler := observe.HTTP(mux)
	send := func(regions []string, idem string, stream bool) *httptest.ResponseRecorder {
		body := fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"test"}],"max_tokens":16,"stream":%t}`, model, stream)
		r := httptest.NewRequestWithContext(ctx, "POST", "/v1/chat/completions", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("Idempotency-Key", idem)
		for _, region := range regions {
			r.Header.Add("X-Chy-Region", region)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	for _, regions := range [][]string{nil, {"us"}, {"US", "US"}, {"GB"}} {
		if w := send(regions, uuid.NewString(), false); w.Code != 403 || calls != 0 {
			t.Fatalf("region %q returned %d and dispatched %d requests", regions, w.Code, calls)
		}
	}
	var rows int
	if err = db.QueryRow(ctx, `SELECT count(*) FROM chy.requests WHERE project_id=$1`, project).Scan(&rows); err != nil || rows != 0 {
		t.Fatalf("region rejection created reservations: %d, err=%v", rows, err)
	}
	wallet := func(balance, held int64) {
		t.Helper()
		var b, h int64
		err := db.QueryRow(ctx, `SELECT balance_micro,held_micro FROM chy.wallets WHERE project_id=$1`, project).Scan(&b, &h)
		if err != nil || b != balance || h != held {
			t.Fatalf("want balance/held %d/%d, got %d/%d, err=%v", balance, held, b, h, err)
		}
	}
	wallet(opening, 0)
	var reviewHolds int64
	var successID string
	for i, tc := range cases {
		active = tc
		stream := tc.reply == interrupted
		key := uuid.NewString()
		w := send([]string{"US"}, key, stream)
		out := w.Body.String()
		id := w.Header().Get("X-Request-Id")
		if calls != i+1 || w.Code != tc.client || uuid.Validate(id) != nil || strings.Contains(out, "private-error-body") || strings.Contains(out, fixtureKey) || strings.Contains(out, upstreamModel) {
			t.Fatalf("%s: status=%d calls=%d, unexpected response or provider data disclosure", tc.name, w.Code, calls)
		}
		if stream {
			if !w.Flushed || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/event-stream") ||
				!strings.Contains(out, `"content":"partial"`) || strings.Count(out, "event: error") != 1 ||
				strings.Index(out, "partial") > strings.Index(out, "event: error") || strings.Contains(out, "[DONE]") || strings.Contains(out, "message_stop") {
				t.Fatalf("invalid interrupted flow: %s", out)
			}
		} else if tc.status == "succeeded" {
			var reply struct{ ID, Model string }
			if json.Unmarshal(w.Body.Bytes(), &reply) != nil || reply.ID != id || reply.Model != model || !strings.Contains(out, "fixture output") {
				t.Fatal("bad normalized production response")
			}
			successID = id
		}
		var status, state, attempt string
		var reserved int64
		var charged, cost *int64
		var usage, event, ledger bool
		err = db.QueryRow(ctx, `SELECT r.status,r.settlement_status,r.reserved_micro,r.charged_micro,a.status,a.cost_micro,
			EXISTS(SELECT 1 FROM chy.usage_records WHERE request_id=r.request_id AND input_tokens=2 AND output_tokens=3),
			EXISTS(SELECT 1 FROM chy.outbox WHERE request_id=r.request_id AND event_type='settle'),
			EXISTS(SELECT 1 FROM chy.ledger WHERE request_id=r.request_id)
			FROM chy.requests r JOIN chy.attempts a USING(request_id)
			WHERE r.project_id=$1 AND r.request_id=$2 AND a.attempt_no=1 AND a.provider_request_id='vendor-ref-123'`, project, id).
			Scan(&status, &state, &reserved, &charged, &attempt, &cost, &usage, &event, &ledger)
		if err != nil || status != tc.status || attempt != status || state != tc.state || reserved <= 0 || ledger || usage != (tc.state == "pending") || event != usage {
			t.Fatalf("%s: unexpected accounting %s/%s attempt=%s usage=%t event=%t ledger=%t, err=%v", tc.name, status, state, attempt, usage, event, ledger, err)
		}
		switch state {
		case "released":
			if charged == nil || *charged != 0 || cost == nil || *cost != 0 {
				t.Fatal("rejected request retained a charge")
			}
			wallet(opening, reviewHolds)
		case "review":
			if charged != nil || cost != nil {
				t.Fatal("unknown usage treated as zero or a confirmed cost")
			}
			reviewHolds += reserved
			wallet(opening, reviewHolds)
			if replay := send([]string{"US"}, key, stream); replay.Code != 409 || calls != i+1 {
				t.Fatal("ambiguous request was replayed")
			}
		case "pending":
			if charged != nil || cost == nil || *cost != 4 {
				t.Fatal("wrong provider cost or premature charge")
			}
			wallet(opening, reviewHolds+reserved)
		}
	}

	// Settle the successful call; unresolved requests must keep exactly their
	// original holds. Parallel package tests must not share this queue.
	for range 64 {
		busy, err := settle.ProcessOne(ctx, db)
		if err != nil {
			t.Fatal(err)
		}
		if !busy {
			break
		}
	}
	wallet(opening-8, reviewHolds)
	var debits, otherDebits int
	err = db.QueryRow(ctx, `SELECT count(*) FILTER(WHERE request_id=$2 AND delta_micro=-8),
		count(*) FILTER(WHERE request_id<>$2 OR delta_micro<>-8)
		FROM chy.ledger WHERE project_id=$1 AND kind='charge'`, project, successID).Scan(&debits, &otherDebits)
	if err != nil || debits != 1 || otherDebits != 0 {
		t.Fatalf("debits=%d extra=%d err=%v", debits, otherDebits, err)
	}
}
