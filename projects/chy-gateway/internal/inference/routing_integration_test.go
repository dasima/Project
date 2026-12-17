package inference_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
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
	"chy/gateway/internal/router"
	"chy/gateway/internal/settle"
	"chy/gateway/internal/store"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

// Both channels serve the same upstream model. Only the HTTP transport is
// simulated so a routing decision must agree with the persisted attempt.
func TestChannelFailoverPostgresRedis(t *testing.T) {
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
	if err := store.Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	opts, err := redis.ParseURL(redisURL)
	if err != nil {
		t.Fatal("invalid CHY_TEST_REDIS_URL")
	}
	cache := redis.NewClient(opts)
	defer cache.Close()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	const opening = 100000
	tenant, project := uuid.NewString(), uuid.NewString()
	token, model := "chy_"+uuid.NewString(), "failover-"+uuid.NewString()
	platformKey := bytes.Repeat([]byte{8}, 32)
	mac := hmac.New(sha256.New, platformKey)
	mac.Write([]byte(token))
	exec(`INSERT INTO chy.tenants(tenant_id,name) VALUES ($1,'failover')`, tenant)
	exec(`INSERT INTO chy.projects(tenant_id,project_id,name) VALUES ($1,$2,'failover')`, tenant, project)
	exec(`INSERT INTO chy.wallets(tenant_id,project_id,balance_micro) VALUES ($1,$2,$3)`, tenant, project, opening)
	exec(`INSERT INTO chy.ledger(tenant_id,project_id,kind,delta_micro,external_ref) VALUES ($1,$2,'credit',$3,$4)`, tenant, project, opening, uuid.NewString())
	exec(`INSERT INTO chy.api_keys(tenant_id,project_id,name,prefix,key_hash) VALUES ($1,$2,'test',$3,$4)`, tenant, project, token[:12], mac.Sum(nil))
	exec(`INSERT INTO chy.models(model_id,enabled) VALUES ($1,true)`, model)
	exec(`INSERT INTO chy.prices(model_id,input_per_million_micro,output_per_million_micro,effective_at)
		VALUES ($1,1000000,2000000,now()-interval '1 hour')`, model)
	exec(`INSERT INTO chy.project_models(tenant_id,project_id,model_id,enabled) VALUES ($1,$2,$3,true)`, tenant, project, model)
	accounts := map[string]provider.Account{}
	for i, key := range []string{"primary", "backup"} {
		id, name := uuid.NewString(), key+"-"+model
		exec(`INSERT INTO chy.channels(channel_id,name,endpoint_ref,secret_ref,contract_ref,allowed_regions,resale_allowed,valid_until,enabled)
			VALUES ($1,$2,'openai',$3,'local-fixture',ARRAY['US'],true,now()+interval '1 day',true)`, id, name, "CHY_PROVIDER_"+strings.ToUpper(key))
		exec(`INSERT INTO chy.routes(model_id,channel_id,upstream_model,priority,enabled,buy_input_per_million_micro,buy_output_per_million_micro)
			VALUES ($1,$2,'fixture-model',$3,true,$4,1000000)`, model, id, i+1, 1000000-i*500000)
		accounts[name] = provider.Account{Provider: "openai", Key: key, Groups: map[string]provider.Group{
			model: {Name: model, Upstream: "fixture-model", Weight: 1},
		}}
	}

	policy, err := router.New(router.Config{Strategy: "priority", FailureThreshold: 1, CooldownSeconds: 60})
	if err != nil {
		t.Fatal(err)
	}
	var calls []string
	transport := fixtureTransport(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		calls = append(calls, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		status, body := 429, `{"error":{"message":"rate limited"}}`
		if len(calls) == 2 {
			status, body = 200, `{"id":"test","model":"fixture-model","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}`
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}, nil
	})
	mux := http.NewServeMux()
	inference.New(inference.Config{DB: db, Redis: cache, HMACKey: platformKey, Accounts: accounts,
		Router: policy, Client: &http.Client{Transport: transport}}).Register(mux)
	handler := observe.HTTP(mux)
	send := func(key string, wantStatus int, wantCalls string, replay ...string) string {
		t.Helper()
		r := httptest.NewRequestWithContext(ctx, "GET", "/v1/models", nil)
		if key != "" {
			body := fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"test"}],"max_tokens":16}`, model)
			if len(replay) == 2 && replay[1] == "idempotency_conflict" {
				body = strings.Replace(body, "test", "different", 1)
			}
			r = httptest.NewRequestWithContext(ctx, "POST", "/v1/chat/completions", strings.NewReader(body))
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("Idempotency-Key", key)
		}
		r.Header.Set("X-Chy-Region", "US")
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != wantStatus || strings.Join(calls, ",") != wantCalls {
			t.Fatalf("status=%d calls=%v, want %d and %q", w.Code, calls, wantStatus, wantCalls)
		}
		if key == "" {
			var list struct{ Data []struct{ ID string } }
			if json.Unmarshal(w.Body.Bytes(), &list) != nil || len(list.Data) != 1 || list.Data[0].ID != model {
				t.Fatalf("expected one public model regardless of channel health: %s", w.Body)
			}
		}
		if len(replay) == 2 {
			var result struct {
				Error struct {
					Code string
					ID   string `json:"request_id"`
				}
			}
			if json.Unmarshal(w.Body.Bytes(), &result) != nil || result.Error.ID != replay[0] || result.Error.Code != replay[1] {
				t.Fatalf("incorrect replay after failover: %s", w.Body)
			}
		}
		return w.Header().Get("X-Request-Id")
	}
	send("", 200, "")
	key := uuid.NewString()
	first := send(key, 503, "primary")
	send(key, 409, "primary", first, "duplicate_request") // An idempotent replay cannot use the backup.
	send("", 200, "primary")
	second := send(uuid.NewString(), 200, "primary,backup")
	third := send(uuid.NewString(), 503, "primary,backup,backup")
	send("", 200, "primary,backup,backup")
	send(uuid.NewString(), 503, "primary,backup,backup") // Neither channel is available.
	send(key, 409, "primary,backup,backup", first, "duplicate_request")
	send(key, 409, "primary,backup,backup", first, "idempotency_conflict")

	for range 64 {
		busy, err := settle.ProcessOne(ctx, db)
		if err != nil {
			t.Fatal(err)
		}
		if !busy {
			break
		}
	}
	checkAttempt := func(id, key, state string, cost, charge int64) {
		t.Helper()
		var ok bool
		err := db.QueryRow(ctx, `SELECT c.name=$3 AND q.settlement_status=$4 AND a.cost_micro=$5 AND q.charged_micro=$6
			FROM chy.requests q JOIN chy.attempts a USING(request_id)
			JOIN chy.routes r ON r.route_id=a.route_id JOIN chy.channels c USING(channel_id)
			WHERE q.project_id=$1 AND q.request_id=$2 AND a.attempt_no=1`, project, id, key+"-"+model, state, cost, charge).Scan(&ok)
		if err != nil || !ok {
			t.Fatalf("wrong channel or settlement for %s, expected %s/%s cost=%d charge=%d err=%v", id, key, state, cost, charge, err)
		}
	}
	checkAttempt(first, "primary", "released", 0, 0)
	checkAttempt(second, "backup", "settled", 4, 8)
	checkAttempt(third, "backup", "released", 0, 0)
	var balance, held int64
	var orders, attempts, charges int
	err = db.QueryRow(ctx, `SELECT balance_micro,held_micro,
		(SELECT count(*) FROM chy.requests WHERE project_id=$1),
		(SELECT count(*) FROM chy.requests JOIN chy.attempts USING(request_id) WHERE project_id=$1),
		(SELECT count(*) FROM chy.ledger WHERE project_id=$1 AND kind='charge')
		FROM chy.wallets WHERE project_id=$1`, project).Scan(&balance, &held, &orders, &attempts, &charges)
	if err != nil || balance != opening-8 || held != 0 || orders != 3 || attempts != 3 || charges != 1 {
		t.Fatalf("balance=%d held=%d orders=%d attempts=%d charges=%d err=%v", balance, held, orders, attempts, charges, err)
	}
}
