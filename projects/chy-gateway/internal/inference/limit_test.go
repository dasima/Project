package inference

import (
	"context"
	"os"
	"testing"
	"time"

	"chy/gateway/internal/provider"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

// Seed timestamps instead of sleeping through an entire rolling window.
// Exercise both scopes and recovery from a gateway that never released a lease.
func TestQuotaLeaseRecoveryRedis(t *testing.T) {
	url := os.Getenv("CHY_TEST_REDIS_URL")
	if url == "" {
		t.Skip("set CHY_TEST_REDIS_URL to disposable Redis")
	}
	opts, err := redis.ParseURL(url)
	if err != nil {
		t.Fatal("invalid CHY_TEST_REDIS_URL")
	}
	cache := redis.NewClient(opts)
	defer cache.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	server := New(Config{Redis: cache})
	p := identity{project: uuid.NewString(), rpm: 1, concurrent: 1}
	model := route{account: provider.Account{Provider: "anthropic"}, group: provider.Group{Name: uuid.NewString(), RPM: 1, Concurrent: 1}}
	gen, count := modelPool(p, model, "messages"), modelPool(p, model, "count")
	first := uuid.NewString()
	old, f := server.acquire(ctx, gen, first)
	if f.status != 0 {
		t.Fatal(f)
	}
	old.dispatched = true
	defer old.release()
	if _, f = server.acquire(ctx, count, uuid.NewString()); f != limited {
		t.Fatalf("count must honor shared generation limits: %v", f)
	}
	now, err := cache.Time(ctx).Result()
	if err != nil {
		t.Fatal(err)
	}
	for _, prefix := range []string{gen.prefix, gen.sharedPrefix} {
		for kind, age := range map[string]time.Duration{"rpm": 61 * time.Second, "active": time.Second} {
			key := prefix + kind
			if ttl, err := cache.PTTL(ctx, key).Result(); err != nil || ttl <= 0 {
				t.Fatalf("missing TTL on %s: %v %v", key, ttl, err)
			}
			if err := cache.ZAddXX(ctx, key, redis.Z{Member: first, Score: float64(now.Add(-age).UnixMilli())}).Err(); err != nil {
				t.Fatal(err)
			}
		}
	}
	next, f := server.acquire(ctx, gen, uuid.NewString())
	if f.status != 0 {
		t.Fatalf("stale lease blocked recovery: %v", f)
	}
	next.dispatched = true
	defer next.release()
	old.release() // Late cleanup must not remove the replacement's permit.
	for _, prefix := range []string{gen.prefix, gen.sharedPrefix} {
		for _, suffix := range []string{"rpm", "active"} {
			ids, err := cache.ZRange(ctx, prefix+suffix, 0, -1).Result()
			if err != nil || len(ids) != 1 || ids[0] != next.id {
				t.Fatalf("wrong surviving request %s %s: %v %v", prefix, suffix, ids, err)
			}
		}
	}
}
