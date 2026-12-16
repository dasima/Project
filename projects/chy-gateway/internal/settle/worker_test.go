package settle

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"testing"
	"time"

	"chy/gateway/internal/store"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func TestStoppedWorker(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := Run(ctx, nil); err != nil {
		t.Fatal(err)
	}
}

// The consumer scans the global queue. Run in a disposable database, with
// other packages' integration suites serialized (go test -p 1 ./...).
func TestWorkerPostgres(t *testing.T) {
	dsn := os.Getenv("CHY_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set CHY_TEST_DATABASE_URL to an isolated PostgreSQL database")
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
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	tenant, project, key := uuid.NewString(), uuid.NewString(), uuid.NewString()
	model, price, route, channel := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	hash := sha256.Sum256([]byte(key))
	exec(`INSERT INTO chy.tenants(tenant_id,name) VALUES($1,'settle-test')`, tenant)
	exec(`INSERT INTO chy.projects(tenant_id,project_id,name) VALUES($1,$2,'worker-test')`, tenant, project)
	exec(`INSERT INTO chy.wallets(tenant_id,project_id,balance_micro) VALUES($1,$2,100000)`, tenant, project)
	exec(`INSERT INTO chy.ledger(tenant_id,project_id,kind,delta_micro,external_ref) VALUES($1,$2,'credit',100000,$3)`, tenant, project, uuid.NewString())
	exec(`INSERT INTO chy.api_keys(tenant_id,project_id,key_id,name,prefix,key_hash) VALUES($1,$2,$3,'test','test',$4)`, tenant, project, key, hash[:])
	exec(`INSERT INTO chy.models(model_id) VALUES($1)`, model)
	exec(`INSERT INTO chy.prices(model_id,price_id,input_per_million_micro,output_per_million_micro,effective_at)
  VALUES($1,$2,500000,1250000,now()-interval '1 day')`, model, price)
	exec(`INSERT INTO chy.project_models(tenant_id,project_id,model_id) VALUES($1,$2,$3)`, tenant, project, model)
	exec(`INSERT INTO chy.channels(channel_id,name,endpoint_ref,secret_ref) VALUES($1,$2,'mock','mock')`, channel, channel)
	exec(`INSERT INTO chy.routes(route_id,model_id,channel_id,upstream_model,buy_input_per_million_micro,buy_output_per_million_micro)
  VALUES($1,$2,$3,'mock',0,0)`, route, model, channel)
	seed := func(status string, amount, input, output int64) string {
		t.Helper()
		id := uuid.NewString()
		state := "held"
		if status == "succeeded" {
			state = "pending"
		}
		exec(`INSERT INTO chy.requests(request_id,tenant_id,project_id,key_id,model_id,price_id,idempotency_key,request_hash,
   status,settlement_status,reserved_micro,created_at,hold_until)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,now()-interval '2 minutes',now()-interval '1 minute')`,
			id, tenant, project, key, model, price, id, hash[:], status, state, amount)
		exec(`UPDATE chy.wallets SET held_micro=held_micro+$2,updated_at=now() WHERE project_id=$1`, project, amount)
		if status != "reserved" {
			exec(`INSERT INTO chy.attempts(request_id,attempt_no,model_id,route_id,status) VALUES($1,1,$2,$3,$4)`, id, model, route, status)
		}
		if state == "pending" {
			if input >= 0 {
				exec(`INSERT INTO chy.usage_records(request_id,attempt_no,input_tokens,output_tokens) VALUES($1,1,$2,$3)`, id, input, output)
			}
			exec(`INSERT INTO chy.outbox(request_id,event_type) VALUES($1,'settle')`, id)
		}
		return id
	}
	check := func(id, state, event string, charged int64) {
		t.Helper()
		var gotState, gotEvent string
		var gotCharge, count, delta int64
		err := db.QueryRow(ctx, `SELECT r.settlement_status,coalesce(o.status,''),coalesce(r.charged_micro,-1),
    (SELECT count(*) FROM chy.ledger l WHERE l.request_id=r.request_id AND l.kind='charge'),
    (SELECT coalesce(sum(delta_micro),0)::bigint FROM chy.ledger l WHERE l.request_id=r.request_id AND l.kind='charge')
    FROM chy.requests r LEFT JOIN chy.outbox o ON o.request_id=r.request_id AND o.event_type='settle'
    WHERE r.request_id=$1`, id).Scan(&gotState, &gotEvent, &gotCharge, &count, &delta)
		if err != nil {
			t.Fatal(err)
		}
		if gotState != state || gotEvent != event || gotCharge != charged ||
			(charged <= 0 && count != 0) || (charged > 0 && (count != 1 || delta != -charged)) {
			t.Fatalf("request %s status=%s event=%s charged=%d ledger count=%d delta=%d", id, gotState, gotEvent, gotCharge, count, delta)
		}
	}
	process := func() {
		t.Helper()
		if found, err := ProcessOne(ctx, db); err != nil || !found {
			t.Fatalf("found=%v err=%v", found, err)
		}
	}
	checkWallet := func(balance, held int64) {
		t.Helper()
		var gotBalance, gotHeld int64
		err := db.QueryRow(ctx, `SELECT balance_micro,held_micro FROM chy.wallets WHERE project_id=$1`, project).Scan(&gotBalance, &gotHeld)
		if err != nil || gotBalance != balance || gotHeld != held {
			t.Fatalf("wallet %d held %d expected %d/%d err=%v", gotBalance, gotHeld, balance, held, err)
		}
	}
	// Concurrent consumers contend on the same wallet. A new, much higher
	// published price must not change earlier requests. 0.5 + 1.25 rounds to 2.
	const count = 16
	ids := make([]string, count)
	for i := range ids {
		ids[i] = seed("succeeded", 10, 1, 1)
	}
	exec(`INSERT INTO chy.prices(model_id,input_per_million_micro,output_per_million_micro) VALUES($1,50000000,50000000)`, model)
	start := make(chan struct{})
	results := make(chan error, 8)
	for range cap(results) {
		go func() {
			<-start
			for {
				found, e := ProcessOne(ctx, db)
				if e != nil || !found {
					results <- e
					return
				}
			}
		}()
	}
	close(start)
	for range cap(results) {
		if err := <-results; err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range ids {
		check(id, "settled", "done", 2)
	}
	checkWallet(100000-count*2, 0)
	// Simulate a repeated delivery after the original transaction committed.
	exec(`UPDATE chy.outbox SET status='ready',processed_at=NULL WHERE request_id=$1`, ids[0])
	process()
	check(ids[0], "settled", "done", 2)
	checkWallet(99968, 0)

	zero := seed("succeeded", 10, 0, 0)
	process()
	check(zero, "settled", "done", 0)
	checkWallet(99968, 0)
	orphan := seed("succeeded", 10, -1, 0)
	process()
	check(orphan, "review", "dead", -1)
	over := seed("succeeded", 1, 1, 1)
	process()
	check(over, "review", "dead", -1)
	checkWallet(99968, 11)

	// A crashed worker loses its lease. Its stale token cannot post money or
	// overwrite the current owner's retry status.
	id := seed("succeeded", 10, 1, 1)
	first, err := claim(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	exec(`UPDATE chy.outbox SET lease_until=now()-interval '1 minute' WHERE event_id=$1`, first.id)
	second, err := claim(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	if first.id != second.id || first.token == second.token || second.failures != 1 {
		t.Fatal("lease not renewed")
	}
	if err = apply(ctx, db, first); !errors.Is(err, errStale) {
		t.Fatalf("stale commit got %v", err)
	}
	if err = retry(ctx, db, first); err != nil {
		t.Fatal(err)
	}
	check(id, "pending", "leased", -1)
	if err = apply(ctx, db, second); err != nil {
		t.Fatal(err)
	}
	check(id, "settled", "done", 2)
	checkWallet(99966, 11)

	// Transient failure schedules a delayed retry, max failures sends to review.
	bad := seed("succeeded", 3, 1, 1)
	e, err := claim(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	if err = retry(ctx, db, e); err != nil {
		t.Fatal(err)
	}
	var delayed bool
	if err = db.QueryRow(ctx, `SELECT available_at>created_at AND retry_count=1 AND lease_token IS NULL
  FROM chy.outbox WHERE event_id=$1`, e.id).Scan(&delayed); err != nil || !delayed {
		t.Fatalf("missing retry delay %v", err)
	}
	check(bad, "pending", "ready", -1)
	exec(`UPDATE chy.outbox SET available_at=now(),retry_count=$2 WHERE request_id=$1`, bad, maxFailures-1)
	e, err = claim(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	if err = retry(ctx, db, e); err != nil {
		t.Fatal(err)
	}
	check(bad, "review", "dead", -1)
	checkWallet(99966, 14)

	unstarted := seed("reserved", 9, 0, 0)
	process()
	check(unstarted, "released", "", 0)
	running := seed("running", 11, 0, 0)
	process()
	check(running, "review", "", -1)
	checkWallet(99966, 25)
}
