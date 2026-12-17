package inference_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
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

// Exercise production routing and admission on separate gateway instances.
// Only the provider transport is simulated. PostgreSQL and Redis are shared.
func TestModelGroupIsolationPostgresRedis(t *testing.T) {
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
	if err := cache.Ping(ctx).Err(); err != nil {
		t.Fatal(err)
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	const opening = 100000
	platformKey := bytes.Repeat([]byte{7}, 32)
	tenant := uuid.NewString()
	exec(`INSERT INTO chy.tenants(tenant_id,name) VALUES ($1,'group-isolation')`, tenant)
	projects := [2]string{uuid.NewString(), uuid.NewString()}
	var tokens [2]string
	for i, project := range projects {
		seed := sha256.Sum256([]byte(uuid.NewString()))
		tokens[i] = "chy_" + base64.RawURLEncoding.EncodeToString(seed[:])
		mac := hmac.New(sha256.New, platformKey)
		mac.Write([]byte(tokens[i]))
		exec(`INSERT INTO chy.projects(tenant_id,project_id,name,rpm_limit,concurrent_limit) VALUES ($1,$2,'group-test',2,1)`, tenant, project)
		exec(`INSERT INTO chy.wallets(tenant_id,project_id,balance_micro) VALUES ($1,$2,$3)`, tenant, project, opening)
		exec(`INSERT INTO chy.ledger(tenant_id,project_id,kind,delta_micro,external_ref) VALUES ($1,$2,'credit',$3,$4)`, tenant, project, opening, uuid.NewString())
		exec(`INSERT INTO chy.api_keys(tenant_id,project_id,name,prefix,key_hash) VALUES ($1,$2,'test',$3,$4)`, tenant, project, tokens[i][:12], mac.Sum(nil))
	}

	// Two different OpenAI channels share a pool. DeepSeek reuses its name.
	accounts := map[string]provider.Account{}
	channel := func(vendor string) string {
		id := uuid.NewString()
		exec(`INSERT INTO chy.channels(channel_id,name,endpoint_ref,secret_ref,contract_ref,allowed_regions,resale_allowed,valid_until,enabled)
			VALUES ($1,$2,$3,'CHY_PROVIDER_FIXTURE','group-test',ARRAY['US'],true,now()+interval '1 day',true)`, id, "fixture-"+id, vendor)
		accounts["fixture-"+id] = provider.Account{Provider: vendor, Key: "local-fixture", Groups: map[string]provider.Group{}}
		return id
	}
	addModel := func(channelID string, group provider.Group) string {
		alias := "group-" + uuid.NewString()
		accounts["fixture-"+channelID].Groups[alias] = group
		exec(`INSERT INTO chy.models(model_id,enabled) VALUES ($1,true)`, alias)
		exec(`INSERT INTO chy.prices(model_id,input_per_million_micro,output_per_million_micro,effective_at)
			VALUES ($1,1000000,2000000,now()-interval '1 hour')`, alias)
		for _, project := range projects {
			exec(`INSERT INTO chy.project_models(tenant_id,project_id,model_id,enabled) VALUES ($1,$2,$3,true)`, tenant, project, alias)
		}
		exec(`INSERT INTO chy.routes(model_id,channel_id,upstream_model,enabled,buy_input_per_million_micro,buy_output_per_million_micro)
			VALUES ($1,$2,$3,true,500000,1000000)`, alias, channelID, group.Upstream)
		return alias
	}
	openAI := channel("openai")
	group := "shared-" + uuid.NewString()
	a := addModel(openAI, provider.Group{Name: group, Upstream: "model-a", RPM: 2, Concurrent: 1})
	b := addModel(channel("openai"), provider.Group{Name: group, Upstream: "model-b", RPM: 2, Concurrent: 1})
	c := addModel(openAI, provider.Group{Name: "independent-" + uuid.NewString(), Upstream: "model-c"})
	d := addModel(channel("deepseek"), provider.Group{Name: group, Upstream: "model-d", RPM: 2, Concurrent: 1})
	// A slow request on one channel must leave all other vendors usable,
	// even when their configured group names are identical.
	otherModels := make(map[string]string)
	for vendor, upstream := range map[string]string{
		"qwen": "qwen3.7-plus", "minimax": "MiniMax-M4", "xai": "grok-4.6",
	} {
		otherModels[vendor] = addModel(channel(vendor), provider.Group{Name: group, Upstream: upstream, RPM: 2, Concurrent: 1})
	}

	started, release := make(chan struct{}), make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	var calls atomic.Int32
	transport := fixtureTransport(func(r *http.Request) (*http.Response, error) {
		defer r.Body.Close()
		if calls.Add(1) == 1 {
			close(started)
			select {
			case <-release:
				return &http.Response{StatusCode: 400, Body: io.NopCloser(strings.NewReader(`{"error":{}}`))}, nil
			case <-r.Context().Done():
				return nil, r.Context().Err()
			}
		}
		const success = `{"id":"vendor-id","model":"fixture","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}`
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(success))}, nil
	})
	replica := func() http.Handler {
		mux := http.NewServeMux()
		inference.New(inference.Config{DB: db, Redis: cache, HMACKey: platformKey, Accounts: accounts,
			Client: &http.Client{Transport: transport, Timeout: 30 * time.Second}}).Register(mux)
		return observe.HTTP(mux)
	}
	first, second := replica(), replica()
	send := func(h http.Handler, project int, modelOrPath, idem string) *httptest.ResponseRecorder {
		var r *http.Request
		if strings.HasPrefix(modelOrPath, "/") {
			r = httptest.NewRequestWithContext(ctx, "GET", modelOrPath, nil)
		} else {
			body := fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"test"}],"max_tokens":16}`, modelOrPath)
			r = httptest.NewRequestWithContext(ctx, "POST", "/v1/chat/completions", strings.NewReader(body))
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("Idempotency-Key", idem)
		}
		r.Header.Set("X-Chy-Region", "US")
		r.Header.Set("Authorization", "Bearer "+tokens[project])
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	check := func(project int, modelOrPath, idem string, want int) {
		t.Helper()
		w := send(second, project, modelOrPath, idem)
		if w.Code != want || (want == 429 && w.Header().Get("Retry-After") == "") {
			t.Fatalf("project %d %s: want %d, got %d: %s", project, modelOrPath, want, w.Code, w.Body)
		}
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		done <- send(first, 0, a, uuid.NewString())
	}()
	defer wg.Wait()
	defer unblock()
	select {
	case <-started:
	case w := <-done:
		t.Fatalf("first call never dispatched: %d %s", w.Code, w.Body)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	retry := uuid.NewString()
	check(0, b, uuid.NewString(), 429)
	check(1, b, retry, 429)
	cardinality := func(key string, want int64) {
		t.Helper()
		if n, err := cache.ZCard(ctx, key).Result(); err != nil || n != want {
			t.Fatalf("quota %s: want %d, got %d, err=%v", key, want, n, err)
		}
	}
	root := "chy:rl:{openai:" + group + "}:"
	cardinality(root+"all:active", 1)
	cardinality(root+"all:rpm", 1)
	cardinality(root+"p:"+projects[1]+":gen:rpm", 0)
	cardinality(root+"p:"+projects[1]+":gen:active", 0)
	var orders int
	var held int64
	err = db.QueryRow(ctx, `SELECT (SELECT count(*) FROM chy.requests WHERE tenant_id=$1),held_micro
		FROM chy.wallets WHERE tenant_id=$1 AND project_id=$2`, tenant, projects[1]).Scan(&orders, &held)
	if err != nil || orders != 1 || held != 0 || calls.Load() != 1 {
		t.Fatalf("rejected calls had side effects: orders=%d held=%d upstream=%d err=%v", orders, held, calls.Load(), err)
	}
	check(0, c, uuid.NewString(), 200)
	duplicate := uuid.NewString()
	check(0, d, duplicate, 200)
	check(0, d, duplicate, 409)
	deep := "chy:rl:{deepseek:" + group + "}:"
	cardinality(deep+"all:rpm", 1) // A local duplicate never reached the provider.
	cardinality(deep+"all:active", 0)
	cardinality(deep+"p:"+projects[0]+":gen:rpm", 2)
	for vendor, alias := range otherModels {
		check(0, alias, uuid.NewString(), 200)
		prefix := "chy:rl:{" + vendor + ":" + group + "}:"
		cardinality(prefix+"all:rpm", 1)
		cardinality(prefix+"all:active", 0)
		cardinality(prefix+"p:"+projects[0]+":gen:rpm", 1)
	}
	check(0, "/v1/balance", "", 200)
	check(0, "/v1/models", "", 200)

	// A rejected upstream call frees concurrency but still consumes one RPM.
	// Gateway rejections consume neither a slot in the window nor an order.
	unblock()
	if w := <-done; w.Code != 400 {
		t.Fatalf("slow provider returned %d: %s", w.Code, w.Body)
	}
	check(1, b, retry, 200)
	check(0, b, uuid.NewString(), 429) // Shared RPM exhausted across projects.
	cardinality(root+"all:active", 0)
	cardinality(root+"all:rpm", 2)
	cardinality(root+"p:"+projects[0]+":gen:rpm", 1)
	check(0, c, uuid.NewString(), 200)
	check(0, c, uuid.NewString(), 429) // Project-only RPM exhausted.
	check(1, c, uuid.NewString(), 200)
	if want := int32(6 + len(otherModels)); calls.Load() != want {
		t.Fatalf("expected %d upstream calls, got %d", want, calls.Load())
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
	// Only successfully completed calls incur a charge of 2 + 3*2 micro.
	for i, completed := range []int64{3 + int64(len(otherModels)), 2} {
		var balance int64
		err := db.QueryRow(ctx, `SELECT balance_micro,held_micro FROM chy.wallets WHERE project_id=$1`, projects[i]).Scan(&balance, &held)
		if err != nil || held != 0 || balance != opening-8*completed {
			t.Fatalf("project %d after settlement: balance=%d held=%d err=%v", i, balance, held, err)
		}
	}
}
