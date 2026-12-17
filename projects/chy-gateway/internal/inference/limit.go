package inference

import (
	"context"
	"time"

	"chy/gateway/internal/observe"
	"github.com/redis/go-redis/v9"
)

// Each pair of keys is a 60 s admission log and a set of concurrent
// 240 s leases. Check every scope before consuming any of them.
var admit = redis.NewScript(`
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
for i=1,#KEYS,2 do
  redis.call('ZREMRANGEBYSCORE',KEYS[i],'-inf',now-60000)
  redis.call('ZREMRANGEBYSCORE',KEYS[i+1],'-inf',now)
  if redis.call('ZCARD',KEYS[i])>=tonumber(ARGV[i+1]) then return i end
  if redis.call('ZCARD',KEYS[i+1])>=tonumber(ARGV[i+2]) then return i+1 end
end
for i=1,#KEYS,2 do
  redis.call('ZADD',KEYS[i],now,ARGV[1])
  redis.call('PEXPIRE',KEYS[i],61000)
  redis.call('ZADD',KEYS[i+1],now+240000,ARGV[1])
  redis.call('PEXPIRE',KEYS[i+1],241000)
end
return 0`)

var releaseLease = redis.NewScript(`
for i=1,#KEYS do redis.call('ZREM',KEYS[i],ARGV[1]) end
return 1`)

type quotaPool struct {
	provider, group, kind                        string
	prefix, sharedPrefix                         string
	rpm, concurrent, sharedRPM, sharedConcurrent int
}

func readPool(p identity) quotaPool {
	return quotaPool{provider: "local", group: "queries", kind: "read",
		prefix: "chy:rl:{read:" + p.project + "}:", rpm: p.rpm, concurrent: p.concurrent}
}

func modelPool(p identity, a route, op string) quotaPool {
	// Provider is from the approved adapter set. Group names are validated
	// when loading the catalog. Never form hash tags from client input.
	root := "chy:rl:{" + a.account.Provider + ":" + a.group.Name + "}:"
	kind := "gen"
	if op == "count" {
		kind = "count"
	}
	return quotaPool{provider: a.account.Provider, group: a.group.Name, kind: kind,
		prefix: root + "p:" + p.project + ":" + kind + ":", rpm: p.rpm, concurrent: p.concurrent,
		sharedPrefix: root + "all:", sharedRPM: a.group.RPM, sharedConcurrent: a.group.Concurrent}
}

type quotaLease struct {
	cache      *redis.Client
	pool       quotaPool
	id         string
	dispatched bool
}

func (q quotaPool) shared() bool { return q.sharedRPM > 0 || q.sharedConcurrent > 0 }

// Both project and optional provider-wide group counters share one hash tag.
// A failed group check leaves the project's RPM and concurrency unchanged.
func (s *Server) acquire(ctx context.Context, q quotaPool, id string) (*quotaLease, fault) {
	keys := []string{q.prefix + "rpm", q.prefix + "active"}
	args := []any{id, q.rpm, q.concurrent}
	if q.shared() {
		keys = append(keys, q.sharedPrefix+"rpm", q.sharedPrefix+"active")
		args = append(args, q.sharedRPM, q.sharedConcurrent)
	}
	code, err := admit.Run(ctx, s.Redis, keys, args...).Int()
	if err != nil || code < 0 || code > len(keys) {
		observe.Admission(q.provider, q.group, q.kind, "redis_error")
		return nil, busy
	}
	results := [...]string{"allowed", "project_rpm", "project_concurrent", "group_rpm", "group_concurrent"}
	observe.Admission(q.provider, q.group, q.kind, results[code])
	if code != 0 {
		return nil, limited
	}
	return &quotaLease{cache: s.Redis, pool: q, id: id}, fault{}
}

func (l *quotaLease) release() {
	q := l.pool
	remove := []string{q.prefix + "active"}
	if q.shared() {
		remove = append(remove, q.sharedPrefix+"active")
		// A failed reservation (e.g. insufficient funds or duplicate intent)
		// costs project RPM but must not exhaust other projects' upstream RPM.
		if !l.dispatched {
			remove = append(remove, q.sharedPrefix+"rpm")
		}
	}
	cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := releaseLease.Run(cleanup, l.cache, remove, l.id).Err(); err != nil {
		observe.LeaseReleaseError(q.provider, q.group, q.kind)
	}
}
